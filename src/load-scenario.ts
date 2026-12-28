import { pathToFileURL } from "node:url";
import { dirname, join, resolve, sep } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, register } from "node:module";
import { Effect, Predicate } from "effect";
import type { Scenario } from "./scenario.js";
import { ConfigError, ScenarioLoadError, messageOf } from "./errors.js";
import { decodeUserConfig } from "./schema/config.js";
import { packageRoot } from "./paths.js";
import { mapPipPath, withCardLogosFrom, withLogoFrom, withThemeFontFrom } from "./config.js";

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
  const graph = collectLocalImportGraph(abs);
  yield* checkSessionCallsInFiles(graph.files, abs);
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
  const config = withCardLogosFrom(
    withLogoFrom(
      withThemeFontFrom(
        yield* decodeUserConfig(scenario.config ?? {}, `The config in ${file}`),
        dirname(abs),
      ),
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

export interface LocalImportGraph {
  /** Entry scenario file (absolute path). */
  entry: string;
  /** All resolved local files including `entry`, in discovery order. */
  files: string[];
  /** Adjacency list: file -> resolved local imports it references. */
  edges: Record<string, string[]>;
}

const LOCAL_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Strip line and block comments while keeping string literals and newlines intact,
 * so static import discovery never picks up commented-out imports.
 */
function stripCommentsOnly(src: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      while (i < stop) {
        out.push(src[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out.push(src[i++]);
      while (i < src.length && src[i] !== quote) {
        if (src[i] === "\\" && i + 1 < src.length) {
          out.push(src[i++], src[i++]);
        } else {
          out.push(src[i++]);
        }
      }
      if (i < src.length) out.push(src[i++]);
      continue;
    }
    out.push(src[i++]);
  }
  return out.join("");
}

/** Extract relative module specifiers referenced by a TypeScript/JavaScript source file. */
export function extractRelativeSpecifiers(src: string): string[] {
  const code = stripCommentsOnly(src);
  const specs = new Set<string>();
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const spec = m[1];
      if (spec && (spec.startsWith("./") || spec.startsWith("../"))) specs.add(spec);
    }
  }
  return [...specs];
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  const clean = specifier.split(/[?#]/)[0];
  const base = resolve(dirname(fromFile), clean);
  const candidates: string[] = [];

  // TypeScript ESM writes `./helper.js` for `./helper.ts`.
  const jsExt = /\.(mjs|cjs|jsx|js)$/.exec(base);
  if (jsExt) {
    const stem = base.slice(0, -jsExt[0].length);
    if (jsExt[1] === "js") candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, base);
    else if (jsExt[1] === "jsx") candidates.push(`${stem}.tsx`, base);
    else if (jsExt[1] === "mjs") candidates.push(`${stem}.mts`, base);
    else if (jsExt[1] === "cjs") candidates.push(`${stem}.cts`, base);
  } else {
    candidates.push(base, ...LOCAL_EXTS.map((ext) => `${base}${ext}`));
  }
  candidates.push(...LOCAL_EXTS.map((ext) => join(base, `index${ext}`)));

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    if (isShared(candidate)) return null;
    return candidate;
  }
  return null;
}

/**
 * Walk local relative imports starting at `entryFile` so static checks and `screenplay dev`
 * cover both the scenario and every local helper it imports (skipping packages and screenplay).
 */
export function collectLocalImportGraph(entryFile: string): LocalImportGraph {
  const entry = resolve(entryFile);
  const files: string[] = [];
  const edges: Record<string, string[]> = {};
  const visited = new Set<string>();
  const queue = [entry];

  while (queue.length) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    files.push(current);
    if (!existsSync(current)) {
      edges[current] = [];
      continue;
    }
    let src = "";
    try {
      src = readFileSync(current, "utf8");
    } catch {
      // Unreadable helper is handled when Node imports it; keep graph traversal resilient.
      edges[current] = [];
      continue;
    }
    const deps: string[] = [];
    for (const spec of extractRelativeSpecifiers(src)) {
      const resolved = resolveLocalModule(current, spec);
      if (!resolved) continue;
      if (!deps.includes(resolved)) deps.push(resolved);
      if (!visited.has(resolved)) queue.push(resolved);
    }
    edges[current] = deps;
  }

  return { entry, files, edges };
}

/**
 * Find unknown `s.<method>()` calls in a source string against known Session members.
 * Pure helper exported for tests and `screenplay dev`.
 */
export function findUnknownSessionCalls(
  src: string,
  known: ReadonlySet<string>,
): { line: number; method: string; guess?: string }[] {
  const lines = blankNonCode(src).split("\n");
  const problems: { line: number; method: string; guess?: string }[] = [];
  lines.forEach((line, i) => {
    for (const m of line.matchAll(/(?<![\w.])s\.(\w+)\s*\(/g)) {
      if (known.has(m[1])) continue;
      const guess =
        [...known].find((k) => k.toLowerCase() === m[1].toLowerCase()) ??
        [...known].find((k) => k.toLowerCase().startsWith(m[1].toLowerCase().slice(0, 5)));
      problems.push({ line: i + 1, method: m[1], ...(guess ? { guess } : {}) });
    }
  });
  return problems;
}

/**
 * Catch a misspelled session method in the scenario or any local helper it imports before a
 * browser launches. Without this, a typo such as `s.waitForUrl` only fails minutes in.
 */
const checkSessionCallsInFiles = Effect.fnUntraced(function* (
  files: readonly string[],
  entryFile: string,
): Effect.fn.Return<void, ScenarioLoadError> {
  const { Session } = yield* Effect.promise(() => import("./runner/session.js"));
  const known = new Set<string>([
    ...Object.getOwnPropertyNames(Session.prototype),
    "page",
    "config",
    "events",
  ]);
  const problems: string[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const found = findUnknownSessionCalls(readFileSync(file, "utf8"), known);
    for (const p of found) {
      const prefix = file === entryFile ? "" : `${file} `;
      problems.push(
        `  ${prefix}line ${p.line}: s.${p.method}() is not a session method${p.guess ? `. Did you mean s.${p.guess}()?` : ""}`,
      );
    }
  }
  if (problems.length)
    return yield* new ScenarioLoadError({
      file: entryFile,
      message: `${entryFile} calls methods the session does not have:\n${problems.join("\n")}`,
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
