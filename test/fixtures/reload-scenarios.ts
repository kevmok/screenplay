/**
 * Loads each scenario given twice, the way the MCP server does across two calls: between the
 * loads, every `<file>.next` in the scenario's folder replaces `<file>`, as an agent's edits would.
 * Prints each scenario's two config names as JSON. It runs in a process of its own because vitest
 * loads modules through Vite, and the cache this is about is Node's.
 */
import { readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadScenario } from "../../src/load-scenario.js";

const names: string[][] = [];
for (const scenario of process.argv.slice(2)) {
  const first = await loadScenario(scenario);
  const dir = dirname(scenario);
  for (const f of readdirSync(dir))
    if (f.endsWith(".next")) renameSync(join(dir, f), join(dir, f.slice(0, -".next".length)));
  const second = await loadScenario(scenario);
  names.push([first.config.name ?? "", second.config.name ?? ""]);
}
console.log(JSON.stringify(names));
