/** What the end-to-end tests share: the CLI to start. */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** When a file under `dir` last changed. */
const newest = (dir: string): number =>
  Math.max(0, ...readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? newest(join(dir, e.name)) : statSync(join(dir, e.name)).mtimeMs)));

const built = resolve("dist/cli.js");

/**
 * The `node` arguments that start the CLI: the build, as an agent runs it, when it is newer than
 * every file in src/, and otherwise the source under tsx. tsx compiles the CLI on every start,
 * which takes seconds, and a file that starts many at once holds every core for as long.
 * `bun run validate` builds before it tests.
 */
export const CLI: readonly string[] =
  existsSync(built) && statSync(built).mtimeMs >= newest(resolve("src")) ? [built] : ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts")];
