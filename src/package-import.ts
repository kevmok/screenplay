/**
 * What a scenario screenplay writes imports screenplay from. `screenplay init`, `screenplay
 * session export`, the MCP export and a script's `journal.export()` all write one. Not in
 * paths.ts, which the render worker loads and which must not load Effect.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Option, Result, Schema } from "effect";
import { packageRoot } from "./paths.js";
import type { ExportRequest } from "./protocol.js";

const PackageName = Schema.Struct({ name: Schema.String });

/** The `name` in a package.json, or nothing when the file is not there or does not read. */
const nameIn = (file: string): string | undefined =>
  existsSync(file)
    ? Option.getOrUndefined(
        Schema.decodeUnknownOption(PackageName)(
          Result.getOrUndefined(Result.try(() => JSON.parse(readFileSync(file, "utf8")))),
        ),
      )?.name
    : undefined;

/** The package, or this repo's source when run from inside it. */
export function packageImport(fromFile: string): string {
  const name = nameIn(join(packageRoot, "package.json")) ?? "screenplay-video";
  if (nameIn(resolve("package.json")) === name && existsSync(resolve("src/index.ts"))) {
    const rel = relative(dirname(resolve(fromFile)), resolve("src/index.js"));
    return rel.startsWith(".") ? rel : `./${rel}`;
  }
  return name;
}

/** What an export asks for, as the CLI, the MCP tool and a script say it. */
export interface ExportOptions {
  readonly file: string;
  readonly name?: string;
  readonly from?: string;
  readonly verify?: boolean;
  readonly force?: boolean;
}

/** How long an export may take: it replays every kept step in a fresh tab. */
export const EXPORT_BUDGET_MS = 180_000;

/** The daemon's Export request for these options, with paths resolved from the working directory. */
export function exportRequest(o: ExportOptions): ExportRequest {
  const file = resolve(o.file);
  return {
    file,
    name: o.name ?? basename(file).replace(/\.[^.]+$/, ""),
    from: o.from ? resolve(o.from) : undefined,
    verify: o.verify,
    force: o.force,
    pkg: packageImport(o.file),
    budget: EXPORT_BUDGET_MS,
  };
}
