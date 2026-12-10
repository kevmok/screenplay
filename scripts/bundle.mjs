/**
 * Bundle the CLI into dist/cli.js, over the file tsc wrote there. Loading effect and effect/cli
 * as hundreds of separate modules costs about 100ms on every start; one bundle costs a few.
 *
 * The commands import their work lazily, and code splitting keeps those imports lazy: without
 * it, esbuild hoists every external import (playwright among them) to the top of the bundle.
 * The chunks sit next to cli.js, so src/paths.ts finds the package root one level up from
 * whichever chunk it lands in.
 *
 * dist/cli.js itself only turns on Node's compile cache and then imports the bundle. Static
 * imports are compiled before a module's first line runs, so the cache has to be on before the
 * bundle loads. Cached, the bundle and Playwright start about 40ms sooner, which is what keeps
 * `screenplay do` from getting slower than the unbundled CLI that loaded no Effect.
 *
 * Left external: packages with native binaries or files they find next to themselves, and tsx
 * and esbuild, which load scenario and code-mode scripts. Everything else tsc emits (index.js,
 * the .d.ts files, the session daemon, the render worker) runs unbundled from dist as before.
 */
import { build } from "esbuild";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dist = "dist";
// Chunk names carry a content hash, so a rebuild leaves the old ones behind.
for (const f of readdirSync(dist)) if (/^cli-[A-Z0-9]+\.js(\.map)?$/.test(f)) rmSync(join(dist, f));
// tsc's map for cli.js describes a file the shim below replaces.
rmSync(join(dist, "cli.js.map"), { force: true });

await build({
  entryPoints: { "cli-main": "src/cli.ts" },
  outdir: dist,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  chunkNames: "cli-[hash]",
  sourcemap: true,
  external: [
    "playwright",
    "playwright-core",
    "@napi-rs/canvas",
    "ffmpeg-static",
    "tsx",
    "esbuild",
    "@screenplay-video/*",
  ],
  logLevel: "warning",
});

writeFileSync(
  join(dist, "cli.js"),
  `#!/usr/bin/env node
// Cached bytecode for the bundle and the modules it loads; see scripts/bundle.mjs.
import { enableCompileCache } from "node:module";
enableCompileCache?.();
await import("./cli-main.js");
`,
);
