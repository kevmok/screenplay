#!/usr/bin/env node
// Builds assets/footage/base.mp4 and ../timeline.json from edit-list.json, beside this file, with the
// shared footage builder, _shared/footage/build.mjs. Its header documents the edit list and the options.
//
// Usage, from anywhere: node <this file> [--out <folder>] [--plan]
// --out writes base.mp4, timeline.json, and the cache to that folder instead, for a regression rebuild.
// --plan prints the timeline without building anything.
// The import below expects this edit at <videos workspace>/<series>/<slug>/edit/.
import { fileURLToPath } from "node:url";
import { main } from "../../../../_shared/footage/build.mjs";

process.exitCode = main([
  fileURLToPath(new URL("edit-list.json", import.meta.url)),
  ...process.argv.slice(2),
]);
