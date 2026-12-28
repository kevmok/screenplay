/**
 * Batch template renderer with upfront Schema validation, shared-capture deduplication,
 * content-addressed output caching, isolated failure reporting, and `batch-manifest.json`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Predicate, Schema } from "effect";
import type { Types } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type * as Worker from "effect/workers/Worker";
import {
  fingerprintPath,
  restoreCacheFile,
  storeCacheFile,
  writeAtomicFile,
} from "../compositor/cache.js";
import { render, RenderLayer } from "../compositor/render.js";
import {
  TemplateError,
  messageOf,
  type BrowserError,
  type FfmpegError,
  type RenderError,
} from "../errors.js";
import type { Ffmpeg } from "../ffmpeg.js";
import { canonicalJson } from "../plugins/abi.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { recordScenario } from "../runner/index.js";
import { defineScenario } from "../scenario.js";
import { describeIssue } from "../schema/issue.js";
import { decodeUserConfig } from "../schema/config.js";
import {
  applyTemplateRenderSpec,
  captureKeyForRow,
  isTemplate,
  normalizeRenderSpec,
  templateConfigForRow,
  type AppliedTemplateRender,
  type Template,
} from "./define-template.js";

export const BATCH_CACHE_VERSION = "b1" as const;
export const BATCH_MANIFEST_FILE = "batch-manifest.json" as const;

export const BatchRowStatus = Schema.Literals(["ok", "failed", "cached", "planned"]);
export type BatchRowStatus = typeof BatchRowStatus.Type;

export const BatchCaptureGroup = Schema.Struct({
  key: Schema.String,
  rows: Schema.mutable(Schema.Array(Schema.Finite)),
  takeDir: Schema.optional(Schema.String),
  reused: Schema.Boolean,
});
export interface BatchCaptureGroup extends Types.DeepMutable<typeof BatchCaptureGroup.Type> {}

export const BatchRowResult = Schema.Struct({
  index: Schema.Finite,
  status: BatchRowStatus,
  captureKey: Schema.String,
  cacheKey: Schema.String,
  outputPath: Schema.optional(Schema.String),
  takeDir: Schema.optional(Schema.String),
  durationMs: Schema.Finite,
  error: Schema.optional(Schema.String),
});
export interface BatchRowResult extends Types.DeepMutable<typeof BatchRowResult.Type> {}

export const BatchManifest = Schema.Struct({
  version: Schema.Literal(1),
  template: Schema.Struct({
    name: Schema.String,
    version: Schema.String,
  }),
  dryRun: Schema.Boolean,
  startedAt: Schema.String,
  finishedAt: Schema.String,
  durationMs: Schema.Finite,
  total: Schema.Finite,
  ok: Schema.Finite,
  cached: Schema.Finite,
  failed: Schema.Finite,
  captureGroups: Schema.mutable(Schema.Array(BatchCaptureGroup)),
  rows: Schema.mutable(Schema.Array(BatchRowResult)),
});
export interface BatchManifest extends Types.DeepMutable<typeof BatchManifest.Type> {}

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonArray = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const decodeBatchManifestSchema = Schema.decodeUnknownEffect(BatchManifest);

/** Parse a `batch-manifest.json` payload with Effect Schema. */
export const decodeBatchManifest = Effect.fnUntraced(function* (
  input: unknown,
  source = BATCH_MANIFEST_FILE,
): Effect.fn.Return<BatchManifest, TemplateError> {
  return yield* decodeBatchManifestSchema(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError(
      (e) =>
        new TemplateError({
          message: `${source} is not valid: ${describeIssue(e.issue).text}.`,
        }),
    ),
  );
});

/** RFC-4180 style CSV parser supporting quoted fields, escaped `""`, commas, and newlines. */
export function parseCsvRows(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }
  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  const out: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key) continue;
      obj[key] = rows[r][c] ?? "";
    }
    out.push(obj);
  }
  return out;
}

/** Parse raw row text as JSONL/NDJSON, JSON array, or CSV. */
export const parseRowsText = Effect.fnUntraced(function* (
  text: string,
  format: "jsonl" | "json" | "csv",
  source = "data",
): Effect.fn.Return<unknown[], TemplateError> {
  if (format === "csv") {
    return parseCsvRows(text);
  }
  if (format === "json") {
    const parsed = yield* decodeJsonArray(text).pipe(
      Effect.mapError(
        (cause) =>
          new TemplateError({
            message: `${source} must be a valid JSON array of row objects: ${messageOf(cause)}`,
            cause,
          }),
      ),
    );
    return [...parsed];
  }
  const lines = text.split(/\r?\n/);
  const rows: unknown[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const item = yield* decodeJsonUnknown(trimmed).pipe(
      Effect.mapError(
        (cause) =>
          new TemplateError({
            row: i + 1,
            message: `${source}:${i + 1} is not valid JSON: ${messageOf(cause)}`,
            cause,
          }),
      ),
    );
    rows.push(item);
  }
  return rows;
});

/** Read and parse a `.jsonl`, `.ndjson`, `.json`, or `.csv` row file. */
export const parseRowsFile = Effect.fnUntraced(function* (
  filePath: string,
): Effect.fn.Return<unknown[], TemplateError> {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    return yield* new TemplateError({ message: `Batch data file not found: ${abs}` });
  }
  const ext = extname(abs).toLowerCase();
  const format =
    ext === ".csv"
      ? "csv"
      : ext === ".json"
        ? "json"
        : ext === ".jsonl" || ext === ".ndjson"
          ? "jsonl"
          : undefined;
  if (!format) {
    return yield* new TemplateError({
      message: `Unsupported data file extension "${ext}" for ${abs}. Use .jsonl, .json, or .csv.`,
    });
  }
  const text = yield* Effect.try({
    try: () => readFileSync(abs, "utf8"),
    catch: (cause) =>
      new TemplateError({
        message: `Could not read ${abs}: ${messageOf(cause)}`,
        cause,
      }),
  });
  return yield* parseRowsText(text, format, abs);
});

/** Validate EVERY row against `template.params` before starting any capture or render. */
export const validateTemplateRows = Effect.fnUntraced(function* <P>(
  template: Template<P>,
  rows: ReadonlyArray<unknown>,
): Effect.fn.Return<P[], TemplateError> {
  const decode = Schema.decodeUnknownEffect(template.params);
  const validated: P[] = [];
  const errors: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const result = yield* Effect.result(decode(rows[i], { errors: "all", reportInput: true }));
    if (result._tag === "Failure") {
      const { text } = describeIssue(result.failure.issue);
      errors.push(`row ${i + 1}: ${text}`);
    } else {
      validated.push(result.success as P);
    }
  }
  if (errors.length > 0) {
    return yield* new TemplateError({
      template: template.name,
      row: Number(errors[0].match(/^row (\d+)/)?.[1] ?? 1),
      message: `Template "${template.name}" rejected ${errors.length} invalid row${errors.length > 1 ? "s" : ""}:\n${errors.join("\n")}`,
    });
  }
  return validated;
});

/** Compute a content fingerprint for an existing take directory (`manifest.json` + frame files). */
export function computeTakeHash(takeDir: string): string {
  const abs = resolve(takeDir);
  const manifestFile = join(abs, "manifest.json");
  if (!existsSync(manifestFile)) {
    return createHash("sha256").update(`missing:${abs}`).digest("hex");
  }
  const memo = new Map<string, string>();
  const hash = createHash("sha256");
  hash.update(fingerprintPath(manifestFile, memo));
  hash.update("\0");
  const raw = readFileSync(manifestFile, "utf8");
  const parsed = Effect.runSync(decodeJsonUnknown(raw).pipe(Effect.orElseSucceed(() => undefined)));
  if (Predicate.isObject(parsed) && Array.isArray(parsed.frames)) {
    const seen = new Set<string>();
    for (const f of parsed.frames) {
      if (Predicate.isObject(f) && Predicate.isString(f.file)) seen.add(f.file);
    }
    for (const file of [...seen].sort()) {
      hash.update(fingerprintPath(join(abs, "frames", file), memo));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

/** Content-addressed batch cache key from `(templateVersion, captureHash, rowDataHash)`. */
export function batchCacheKey(input: {
  templateName: string;
  templateVersion: string;
  captureHash: string;
  rowDataHash: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        v: BATCH_CACHE_VERSION,
        templateName: input.templateName,
        templateVersion: input.templateVersion,
        captureHash: input.captureHash,
        rowDataHash: input.rowDataHash,
      }),
    )
    .digest("hex");
}

export interface PlannedBatchRow<P> {
  readonly index: number;
  readonly params: P;
  readonly captureKey: string;
  readonly applied: AppliedTemplateRender;
  readonly outputPath: string;
  readonly format: string;
  readonly rowDataHash: string;
}

export interface RenderBatchOptions<P> {
  readonly template: Template<P>;
  readonly rows: ReadonlyArray<unknown>;
  /** Output directory for rendered files, `.batch-cache/`, and `batch-manifest.json`. */
  readonly outDir: string;
  /** Optional existing take directory to reuse for every capture group. */
  readonly takeDir?: string;
  /** Max concurrent row renders. Default 4. */
  readonly concurrency?: number;
  /** Validate and group rows, write `batch-manifest.json`, and skip capture/render. */
  readonly dryRun?: boolean;
  /** Override cache directory. Default `<outDir>/.batch-cache`. */
  readonly cacheDir?: string;
  /** Disable batch output caching when true. */
  readonly noCache?: boolean;
  /** Extra plugin module paths loaded for every row. */
  readonly plugins?: ReadonlyArray<string>;
  /** Optional PluginRegistry instance. */
  readonly pluginRegistry?: PluginRegistry;
  /** Generate keyframe contact sheets for rendered videos. Default false in batch mode. */
  readonly contactSheet?: boolean;
  readonly log?: (msg: string) => void;
  /**
   * Optional custom capture hook used instead of Playwright `recordScenario` (for testing or
   * custom capture drivers). Receives the capture group key and representative validated params.
   */
  readonly captureTake?: (input: {
    groupKey: string;
    params: P;
    config: ReturnType<typeof templateConfigForRow<P>>;
    takeDir: string;
  }) => Promise<string>;
}

/** Plan grouping and per-row render specs after upfront Schema validation. */
export const planBatch = Effect.fnUntraced(function* <P>(
  opts: Pick<RenderBatchOptions<P>, "template" | "rows" | "outDir" | "takeDir" | "plugins">,
): Effect.fn.Return<
  {
    validated: P[];
    plannedRows: PlannedBatchRow<P>[];
    groups: Map<string, { key: string; rows: number[]; firstParams: P }>;
  },
  TemplateError
> {
  const validated = yield* validateTemplateRows(opts.template, opts.rows);
  const outDir = resolve(opts.outDir);
  const plannedRows: PlannedBatchRow<P>[] = [];
  const groups = new Map<string, { key: string; rows: number[]; firstParams: P }>();

  for (let i = 0; i < validated.length; i++) {
    const params = validated[i];
    const baseCfg = templateConfigForRow(opts.template, params, i);
    const captureKey = opts.takeDir
      ? createHash("sha256")
          .update(`take:${resolve(opts.takeDir)}`)
          .digest("hex")
          .slice(0, 16)
      : captureKeyForRow(opts.template, params, i);
    const rawSpec = opts.template.render
      ? opts.template.render(params, { index: i, outDir, takeDir: opts.takeDir })
      : undefined;
    const spec = normalizeRenderSpec(rawSpec);
    const applied = applyTemplateRenderSpec(baseCfg, spec);
    const mergedPlugins = [...new Set([...(opts.plugins ?? []), ...applied.plugins])];
    const finalApplied: AppliedTemplateRender = {
      ...applied,
      plugins: mergedPlugins,
      config: mergedPlugins.length ? { ...applied.config, plugins: mergedPlugins } : applied.config,
    };
    const format = finalApplied.format ?? finalApplied.config.output?.format ?? "mp4";
    const defaultExt = format === "tour" || format === "player" ? "html" : format;
    const outputPath = finalApplied.outFile
      ? resolve(outDir, finalApplied.outFile)
      : join(outDir, `row-${String(i + 1).padStart(3, "0")}.${defaultExt}`);

    const rowDataHash = createHash("sha256")
      .update(
        canonicalJson({
          params,
          config: finalApplied.config,
          locale: finalApplied.locale,
          preset: finalApplied.preset,
          format,
          overlays: finalApplied.overlays.map((o) => ({
            name: o.name,
            at: o.at,
            until: o.until,
            rect: o.rect,
            opacity: o.opacity,
            path: o.path,
            rgbaLen: o.rgba?.data.byteLength,
          })),
          plugins: finalApplied.plugins,
        }),
      )
      .digest("hex");

    plannedRows.push({
      index: i,
      params,
      captureKey,
      applied: finalApplied,
      outputPath,
      format,
      rowDataHash,
    });

    const existing = groups.get(captureKey);
    if (existing) {
      existing.rows.push(i);
    } else {
      groups.set(captureKey, { key: captureKey, rows: [i], firstParams: params });
    }
  }

  return { validated, plannedRows, groups };
});

/**
 * Effect program executing a template batch with shared-capture fan-out, content-addressed
 * caching, isolated row failures, and `batch-manifest.json` output.
 */
export const renderBatchEffect = Effect.fn("Templates.renderBatch")(function* <P>(
  opts: RenderBatchOptions<P>,
): Effect.fn.Return<
  BatchManifest,
  TemplateError | RenderError | FfmpegError | BrowserError,
  Ffmpeg | Worker.WorkerPlatform | ChildProcessSpawner.ChildProcessSpawner
> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const outDir = resolve(opts.outDir);
  const cacheDir = resolve(opts.cacheDir ?? join(outDir, ".batch-cache"));
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 4));
  const log = opts.log ?? (() => {});

  const { plannedRows, groups } = yield* planBatch(opts);
  mkdirSync(outDir, { recursive: true });

  const captureGroups: BatchCaptureGroup[] = [];
  const takeDirByKey = new Map<string, string>();
  const takeHashByKey = new Map<string, string>();

  if (opts.dryRun) {
    const rows: BatchRowResult[] = plannedRows.map((row) => {
      const cacheKey = batchCacheKey({
        templateName: opts.template.name,
        templateVersion: opts.template.version,
        captureHash: row.captureKey,
        rowDataHash: row.rowDataHash,
      });
      return {
        index: row.index,
        status: "planned",
        captureKey: row.captureKey,
        cacheKey,
        outputPath: row.outputPath,
        ...(opts.takeDir ? { takeDir: resolve(opts.takeDir) } : {}),
        durationMs: 0,
      };
    });
    for (const g of groups.values()) {
      captureGroups.push({
        key: g.key,
        rows: [...g.rows],
        ...(opts.takeDir ? { takeDir: resolve(opts.takeDir) } : {}),
        reused: Boolean(opts.takeDir),
      });
    }
    const finishedMs = Date.now();
    const manifest: BatchManifest = {
      version: 1,
      template: { name: opts.template.name, version: opts.template.version },
      dryRun: true,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - startedMs,
      total: rows.length,
      ok: 0,
      cached: 0,
      failed: 0,
      captureGroups,
      rows,
    };
    writeAtomicFile(join(outDir, BATCH_MANIFEST_FILE), JSON.stringify(manifest, null, 2));
    return manifest;
  }

  // Step 1: Acquire one take directory per unique capture key.
  for (const g of groups.values()) {
    if (opts.takeDir) {
      const absTake = resolve(opts.takeDir);
      if (!existsSync(join(absTake, "manifest.json"))) {
        return yield* new TemplateError({
          template: opts.template.name,
          message: `Shared take directory is missing manifest.json: ${absTake}`,
        });
      }
      takeDirByKey.set(g.key, absTake);
      takeHashByKey.set(g.key, computeTakeHash(absTake));
      captureGroups.push({
        key: g.key,
        rows: [...g.rows],
        takeDir: absTake,
        reused: true,
      });
      continue;
    }

    const groupTakeDir = join(outDir, ".takes", g.key);
    const baseCfg = templateConfigForRow(opts.template, g.firstParams, g.rows[0]);
    if (opts.captureTake) {
      const produced = yield* Effect.tryPromise({
        try: () =>
          opts.captureTake!({
            groupKey: g.key,
            params: g.firstParams,
            config: baseCfg,
            takeDir: groupTakeDir,
          }),
        catch: (cause) =>
          new TemplateError({
            template: opts.template.name,
            message: `Capture failed for group ${g.key}: ${messageOf(cause)}`,
            cause,
          }),
      });
      takeDirByKey.set(g.key, produced);
      takeHashByKey.set(g.key, computeTakeHash(produced));
      captureGroups.push({ key: g.key, rows: [...g.rows], takeDir: produced, reused: false });
      continue;
    }

    if (!opts.template.capture) {
      return yield* new TemplateError({
        template: opts.template.name,
        message: `Template "${opts.template.name}" has no capture() function. Pass --take <dir> to reuse an existing recording.`,
      });
    }

    const scenario = defineScenario(baseCfg, async (s) => {
      await opts.template.capture!(s, g.firstParams);
    });
    const recorded = yield* Effect.tryPromise({
      try: () => recordScenario(scenario, { outDir: groupTakeDir, log }),
      catch: (cause) =>
        new TemplateError({
          template: opts.template.name,
          message: `Capture failed for group ${g.key}: ${messageOf(cause)}`,
          cause,
        }),
    });
    takeDirByKey.set(g.key, recorded.outDir);
    takeHashByKey.set(g.key, computeTakeHash(recorded.outDir));
    captureGroups.push({
      key: g.key,
      rows: [...g.rows],
      takeDir: recorded.outDir,
      reused: false,
    });
  }

  // Step 2: Fan out per-row renders with bounded concurrency and isolated failure handling.
  const rowResults = yield* Effect.forEach(
    plannedRows,
    (row) =>
      Effect.gen(function* () {
        const rowStart = Date.now();
        const takeDir = takeDirByKey.get(row.captureKey)!;
        const captureHash = takeHashByKey.get(row.captureKey)!;
        const cacheKey = batchCacheKey({
          templateName: opts.template.name,
          templateVersion: opts.template.version,
          captureHash,
          rowDataHash: row.rowDataHash,
        });
        const ext = extname(row.outputPath) || `.${row.format}`;
        const cacheFile = join(cacheDir, `${cacheKey}${ext}`);

        if (!opts.noCache && existsSync(cacheFile)) {
          mkdirSync(dirname(row.outputPath), { recursive: true });
          if (restoreCacheFile(cacheFile, row.outputPath)) {
            return {
              index: row.index,
              status: "cached" as const,
              captureKey: row.captureKey,
              cacheKey,
              outputPath: row.outputPath,
              takeDir,
              durationMs: Date.now() - rowStart,
            };
          }
        }

        const outputs = row.applied.preset
          ? [{ preset: row.applied.preset, file: row.outputPath }]
          : [{ file: row.outputPath }];

        const rendered = yield* render({
          recordingDir: takeDir,
          outputs,
          config: row.applied.config,
          locale: row.applied.locale,
          noSaveLook: true,
          contactSheet: opts.contactSheet ?? false,
          plugins: row.applied.plugins.length ? row.applied.plugins : undefined,
          pluginRegistry: opts.pluginRegistry,
          pluginOverlays: row.applied.overlays.length ? row.applied.overlays : undefined,
          extraFormat: row.applied.format,
          log,
        }).pipe(
          Effect.map((res) => ({ _tag: "Ok" as const, res })),
          Effect.catch((err) => Effect.succeed({ _tag: "Err" as const, err })),
        );

        if (rendered._tag === "Err") {
          return {
            index: row.index,
            status: "failed" as const,
            captureKey: row.captureKey,
            cacheKey,
            outputPath: row.outputPath,
            takeDir,
            durationMs: Date.now() - rowStart,
            error: rendered.err.message,
          };
        }

        const finalFile = rendered.res.outFile || row.outputPath;
        if (!opts.noCache && existsSync(finalFile) && statSync(finalFile).isFile()) {
          storeCacheFile(cacheFile, finalFile);
        }
        return {
          index: row.index,
          status: "ok" as const,
          captureKey: row.captureKey,
          cacheKey,
          outputPath: finalFile,
          takeDir,
          durationMs: Date.now() - rowStart,
        };
      }),
    { concurrency },
  );

  const ok = rowResults.filter((r) => r.status === "ok").length;
  const cached = rowResults.filter((r) => r.status === "cached").length;
  const failed = rowResults.filter((r) => r.status === "failed").length;
  const finishedMs = Date.now();
  const manifest: BatchManifest = {
    version: 1,
    template: { name: opts.template.name, version: opts.template.version },
    dryRun: false,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    total: rowResults.length,
    ok,
    cached,
    failed,
    captureGroups,
    rows: rowResults,
  };
  writeAtomicFile(join(outDir, BATCH_MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  return manifest;
});

/** Promise facade for `renderBatchEffect`. */
export const renderBatch = <P>(opts: RenderBatchOptions<P>): Promise<BatchManifest> =>
  Effect.runPromise(renderBatchEffect(opts).pipe(Effect.provide(RenderLayer)));

/** Dynamically import a template module exporting `default` or `template`. */
export const importTemplate = Effect.fnUntraced(function* (
  file: string,
): Effect.fn.Return<Template<unknown>, TemplateError> {
  const abs = resolve(file);
  if (!existsSync(abs)) {
    return yield* new TemplateError({ message: `Template file not found: ${abs}` });
  }
  const mod: unknown = yield* Effect.tryPromise({
    try: async () => import(pathToFileURL(abs).href),
    catch: (cause) =>
      new TemplateError({
        message: `Could not load template module ${abs}: ${messageOf(cause)}`,
        cause,
      }),
  });
  const exports = Predicate.isObject(mod) ? mod : {};
  const cjs = Predicate.isObject(exports.default) ? exports.default : {};
  const found = [exports.default, exports.template, cjs.default, cjs.template].find(isTemplate);
  if (!found) {
    return yield* new TemplateError({
      message: `${file} must export a template created with defineTemplate().`,
    });
  }
  if (typeof found.config === "object" && found.config !== null) {
    yield* decodeUserConfig(found.config, `The config in template ${file}`).pipe(
      Effect.mapError(
        (cause) =>
          new TemplateError({
            template: found.name,
            message: cause.message,
            cause,
          }),
      ),
    );
  }
  return found;
});
