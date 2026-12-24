import { pathToFileURL } from "node:url";
import { dirname, join, resolve, sep } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { Effect, Predicate } from "effect";
import type { Scenario } from "./scenario.js";
import { ConfigError, ScenarioLoadError, messageOf } from "./errors.js";
import { decodeUserConfig } from "./schema/config.js";
import { packageRoot } from "./paths.js";
import { mapPipPath, withLogoFrom, withThemeFontFrom } from "./config.js";

/**
 * Import a .ts/.js scenario file and return its default (or `scenario`) export, with its config
 * checked against the config schema.
 */
export const importScenario = Effect.fn("LoadScenario.importScenario")(function* (
  file: string,
): Effect.fn.Return<Scenario, ScenarioLoadError | ConfigError> {
  const abs = resolve(file);
  if (!existsSync(abs))
    return yield* new ScenarioLoadError({ file: abs, message: `Scenario file not found: ${abs}` });
  yield* checkSessionCalls(abs);
  const mod: unknown = yield* Effect.tryPromise({
    try: async () => {
      await (loader ??= setUpLoader());
      for (const key of Object.keys(moduleCache)) if (!isShared(key)) delete moduleCache[key];
      return import(`${pathToFileURL(abs).href}?${LOAD_PARAM}=${++loads}`);
    },
    catch: (cause) => new ScenarioLoadError({ file: abs, message: messageOf(cause), cause }),
  });
  const exports = Predicate.isObject(mod) ? mod : {};
  // A .ts file in a package without {"type":"module"} is loaded as CommonJS, and its exports
  // arrive one level down, as the default export's fields.
  const cjs = Predicate.isObject(exports.default) ? exports.default : {};
  const sc = [exports.default, exports.scenario, cjs.default, cjs.scenario].find(
    (c) => Predicate.isObject(c) && Predicate.isFunction(c.run),
  );
  if (!sc)
    return yield* new ScenarioLoadError({
      file: abs,
      message: `${file} must export a scenario created with defineScenario().`,
    });
  const scenario = sc as unknown as Scenario;
  // The scenario's theme font, logo, and picture-in-picture clip live relative to its own folder.
  const config = withLogoFrom(
    withThemeFontFrom(
      yield* decodeUserConfig(scenario.config ?? {}, `The config in ${file}`),
      dirname(abs),
    ),
    dirname(abs),
  );
  if (config.frame?.pip)
    config.frame.pip = mapPipPath(config.frame.pip, (path) => resolve(dirname(abs), path));
  return { ...scenario, config, file: abs };
});

/** {@link importScenario} for code outside Effect. */
export const loadScenario = (file: string): Promise<Scenario> =>
  Effect.runPromise(importScenario(file));

/*
 * The MCP server loads a scenario in its own process on every call that runs one, and that
 * process outlives the agent's edits to the scenario and to the helpers it imports. Node keeps a
 * module for the life of the process, by URL for ES modules and by path for CommonJS, so each load
 * reads every file again except the shared ones: packages, and screenplay's own code. Those load
 * once.
 *
 * Each load gets a number, which its URL carries as a query, and a resolve hook passes the number
 * on to every file that URL imports, so the whole graph is new. CommonJS ignores the query, so
 * its cache is cleared of the same files before each load. tsx is registered for the process, not
 * per load: per load, it gave each load its own copy of every package too (about 27 MB a load for
 * a scenario that imports screenplay) and added another loader hook each time. Node never frees an
 * ES module, so each load still leaves its own files' modules behind, about 10 KB for a small
 * scenario.
 */
const LOAD_PARAM = "screenplay-load";
let loads = 0;
let loader: Promise<void> | undefined;
const moduleCache = createRequire(import.meta.url).cache;
const sharedDirs = [join(packageRoot, "src"), join(packageRoot, "dist")];
const isShared = (path: string) =>
  path.includes(`${sep}node_modules${sep}`) || sharedDirs.some((dir) => path.startsWith(dir + sep));

// Runs in the loader's thread, so it is plain JavaScript that reaches nothing in this module.
const RESOLVE_HOOK = `
let shared = [];
export function initialize(data) { shared = data.shared; }
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  const load = context.parentURL && URL.canParse(context.parentURL) ? new URL(context.parentURL).searchParams.get(${JSON.stringify(LOAD_PARAM)}) : null;
  if (!load || !resolved.url.startsWith("file:") || resolved.url.includes("/node_modules/") || shared.some((dir) => resolved.url.startsWith(dir))) return resolved;
  const url = new URL(resolved.url);
  url.searchParams.set(${JSON.stringify(LOAD_PARAM)}, load);
  return { ...resolved, url: url.href };
}`;

async function setUpLoader() {
  // tsx goes first: hooks run newest first, so the resolve hook sees the file tsx resolved
  // (helper.ts for "./helper.js"). Its CommonJS half lets a .ts file loaded as CommonJS
  // require other .ts files.
  const [esm, cjs] = await Promise.all([import("tsx/esm/api"), import("tsx/cjs/api")]);
  esm.register();
  cjs.register();
  register(`data:text/javascript,${encodeURIComponent(RESOLVE_HOOK)}`, {
    data: { shared: sharedDirs.map((dir) => `${pathToFileURL(dir).href}/`) },
  });
}

/**
 * Catch a misspelled session method before a browser launches. Without this, a typo such
 * as `s.waitForUrl` only fails when the run reaches it, which can be minutes in.
 */
const checkSessionCalls = Effect.fnUntraced(function* (
  abs: string,
): Effect.fn.Return<void, ScenarioLoadError> {
  const { Session } = yield* Effect.promise(() => import("./runner/session.js"));
  const known = new Set<string>([
    ...Object.getOwnPropertyNames(Session.prototype),
    "page",
    "config",
    "events",
  ]);
  const lines = blankNonCode(readFileSync(abs, "utf8")).split("\n");
  const problems: string[] = [];
  lines.forEach((line, i) => {
    for (const m of line.matchAll(/(?<![\w.])s\.(\w+)\s*\(/g)) {
      if (known.has(m[1])) continue;
      const guess =
        [...known].find((k) => k.toLowerCase() === m[1].toLowerCase()) ??
        [...known].find((k) => k.toLowerCase().startsWith(m[1].toLowerCase().slice(0, 5)));
      problems.push(
        `  line ${i + 1}: s.${m[1]}() is not a session method${guess ? `. Did you mean s.${guess}()?` : ""}`,
      );
    }
  });
  if (problems.length)
    return yield* new ScenarioLoadError({
      file: abs,
      message: `${abs} calls methods the session does not have:\n${problems.join("\n")}`,
    });
});

/**
 * Replace the contents of comments, strings, and template literals with spaces, keeping
 * newlines so line numbers hold. Code inside `${}` stays, since it can call the session.
 * Page scripts written as strings often have their own `s` variable, and they must not
 * be read as session calls.
 */
export function blankNonCode(src: string): string {
  const out: string[] = [];
  // Each entry is the `{}` depth inside one open `${}`. Empty means plain code.
  const holes: number[] = [];
  let i = 0;
  const blank = (end: number) => {
    for (; i < end; i++) out.push(src[i] === "\n" ? "\n" : " ");
  };
  const quoted = (quote: string) => {
    let j = i + 1;
    while (j < src.length && src[j] !== quote && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
    blank(Math.min(j + 1, src.length));
  };
  /** Blank template text from `i` up to the closing backtick or the next `${`. */
  const template = () => {
    let j = i;
    while (j < src.length && src[j] !== "`" && !(src[j] === "$" && src[j + 1] === "{"))
      j += src[j] === "\\" ? 2 : 1;
    if (src[j] === "`") return blank(j + 1);
    blank(Math.min(j + 2, src.length));
    if (j < src.length) holes.push(0);
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      blank(end < 0 ? src.length : end);
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      blank(end < 0 ? src.length : end + 2);
    } else if (c === '"' || c === "'") quoted(c);
    else if (c === "`") {
      blank(i + 1);
      template();
    } else if (c === "}" && holes.length && holes[holes.length - 1] === 0) {
      holes.pop();
      blank(i + 1);
      template();
    } else {
      if (holes.length && c === "{") holes[holes.length - 1]++;
      if (holes.length && c === "}") holes[holes.length - 1]--;
      out.push(c);
      i++;
    }
  }
  return out.join("");
}
