import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Where screenplay's own files are. Bundling inlines modules into the dist/cli-*.js chunks, which
 * moves each module's import.meta.url, so they find files from this module instead. It sits one
 * level under the package root as src/paths.ts, as dist/paths.js, and inside a chunk alike.
 */
const here = fileURLToPath(import.meta.url);

/** Running from source through tsx, inside this repo. */
export const fromSource = here.endsWith(".ts");

export const packageRoot = join(dirname(here), "..");

/** A built file, such as `runner/session-daemon.js`. Child processes run the build even from source. */
export const distFile = (rel: string) => join(packageRoot, "dist", rel);
