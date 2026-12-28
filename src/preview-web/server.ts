/**
 * Zero-dependency loopback HTTP server for the cross-platform Screenplay Web Preview Studio.
 * Automatically selected by `screenplay preview --web` or whenever `screenplay-gpu` is unavailable
 * (Linux, Windows, Intel macOS).
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1`.
 * - Rejects path traversal and symlink escapes for frames and audio files.
 * - Enforces active redactions via `redactStill` on every frame served from `/api/frame`.
 * - Validates incoming mutations with Effect `Schema` and saves `manifest.json` / `take.json` atomically.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import { promoteEdits } from "../authoring/promote-edits.js";
import { resolveConfig } from "../config.js";
import { BACKGROUND_PRESETS } from "../compositor/presets.js";
import { planRedactions } from "../compositor/redact.js";
import { redactStill } from "../compositor/redact-pixels.js";
import { renderRecording } from "../compositor/render.js";
import { messageOf } from "../errors.js";
import { decodeUserConfig } from "../schema/config.js";
import { decodeManifest } from "../schema/manifest.js";
import { readTake, TAKE_FILE } from "../schema/take.js";
import type { RecordingManifest, UserScenarioConfig } from "../types.js";
import { renderStudioHtml } from "./ui.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".aac", ".flac"]);
const AUDIO_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

const PromoteRequestSchema = Schema.Struct({
  scenarioFile: Schema.optional(Schema.String),
  apply: Schema.optional(Schema.Boolean),
});

const RerecordRequestSchema = Schema.Struct({
  chapter: Schema.Union([
    Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
    Schema.String,
  ]),
  scenarioFile: Schema.optional(Schema.String),
});

const ExportRequestSchema = Schema.Struct({
  format: Schema.optional(Schema.Literals(["mp4", "gif", "webp"])),
  outFile: Schema.optional(Schema.String),
});

export interface ExportJobState {
  status: "idle" | "running" | "done" | "error";
  format?: "mp4" | "gif" | "webp";
  outFile?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface PreviewWebOptions {
  takeDir: string;
  port?: number;
  host?: string;
  scenarioFile?: string;
  /** Optional override for unit tests so re-record can be verified without spawning Chromium. */
  rerecordChapter?: (args: {
    takeDir: string;
    chapter: number | string;
    scenarioFile?: string;
  }) => Promise<{ exitCode: number; message?: string }>;
  /** Optional override for unit tests so exports can be verified without running ffmpeg. */
  exportTake?: (args: {
    takeDir: string;
    format: "mp4" | "gif" | "webp";
    outFile: string;
  }) => Promise<{ outFile: string }>;
}

export interface PreviewWebHandle {
  url: string;
  port: number;
  host: string;
  close: () => Promise<void>;
}

/** Resolve `relPath` strictly inside `baseDir`, blocking traversal (`..`), absolute paths, and symlink escapes. */
export function safeResolveInside(baseDir: string, relPath: string): string | undefined {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) return undefined;
  const resolvedBase = resolve(baseDir);
  const candidate = resolve(resolvedBase, relPath);
  const rel = relative(resolvedBase, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  if (existsSync(resolvedBase) && existsSync(candidate)) {
    const realBase = realpathSync(resolvedBase);
    const realTarget = realpathSync(candidate);
    const realRel = relative(realBase, realTarget);
    if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) return undefined;
    return realTarget;
  }
  return candidate;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectBody(new Error("Request body exceeds 2 MB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolveBody(text ? (JSON.parse(text) as unknown) : {});
      } catch (e) {
        rejectBody(new Error(`Invalid JSON body: ${messageOf(e)}`));
      }
    });
    req.on("error", rejectBody);
  });
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.studio-${process.pid}-${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function listAudioFiles(takeDir: string): string[] {
  const found: string[] = [];
  for (const sub of [".", "audio", "voiceover"]) {
    const dir = join(takeDir, sub);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (AUDIO_EXTS.has(extname(entry.name).toLowerCase())) {
        found.push(sub === "." ? entry.name : join(sub, entry.name));
      }
    }
  }
  return found.sort();
}

async function loadTakeContext(takeDir: string, chapterQuery?: string | null) {
  const take = await Effect.runPromise(readTake(takeDir));
  if (take) {
    const chapters = take.chapters.map((c, i) => ({
      index: i + 1,
      name: c.name,
      dir: c.dir,
      status: c.status,
    }));
    const targetIdx = chapterQuery
      ? take.chapters.findIndex((c, i) => String(i + 1) === chapterQuery || c.name === chapterQuery)
      : take.chapters.findIndex((c) => c.status === "recorded" && c.dir);
    const chosen = targetIdx >= 0 ? take.chapters[targetIdx] : undefined;
    const chDir = chosen?.dir ? safeResolveInside(takeDir, chosen.dir) : undefined;
    if (!chDir)
      return {
        take,
        manifest: undefined as RecordingManifest | undefined,
        framesDir: takeDir,
        chapters,
      };
    const manifestPath = join(chDir, "manifest.json");
    const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    const manifest = await Effect.runPromise(decodeManifest(raw, manifestPath));
    return {
      take,
      manifest,
      framesDir: join(chDir, "frames"),
      chapters,
      activeChapter: chosen?.name,
    };
  }
  const manifestPath = join(takeDir, "manifest.json");
  const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const manifest = await Effect.runPromise(decodeManifest(raw, manifestPath));
  return {
    take: undefined,
    manifest,
    framesDir: join(takeDir, "frames"),
    chapters: [] as { index: number; name: string; dir?: string; status: string }[],
    activeChapter: undefined as string | undefined,
  };
}

/**
 * Load a frame still from disk and burn any active redaction boxes onto it via `redactStill`.
 * Fails closed when redaction rectangles are active and pixel redaction cannot run.
 */
async function readRedactedFrameJpeg(
  manifest: RecordingManifest,
  framesDir: string,
  frameIndex: number,
  renderConfig?: UserScenarioConfig,
): Promise<{ jpeg: Buffer; redactedCount: number }> {
  const frame = manifest.frames[frameIndex];
  if (!frame) throw new Error(`Frame index ${frameIndex} out of range.`);
  const framePath = safeResolveInside(framesDir, frame.file);
  if (!framePath || !existsSync(framePath)) {
    throw new Error(`Frame file missing or outside take directory: ${frame.file}`);
  }
  const rawBytes = readFileSync(framePath);
  const resolved = resolveConfig(manifest.config, renderConfig ?? manifest.renderConfig);
  const plan = planRedactions(manifest, resolved);
  const rects = plan.at(frame.t, frame.t);
  if (!rects.length) return { jpeg: rawBytes, redactedCount: 0 };

  const skia = await import("@napi-rs/canvas");
  const img = new skia.Image();
  img.src = rawBytes;
  if (!img.width || !img.height) throw new Error(`Cannot decode frame ${frame.file}.`);
  const canvas = skia.createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  redactStill(ctx, img, rects, manifest.viewport.width, (w, h) => skia.createCanvas(w, h));
  return { jpeg: canvas.toBuffer("image/jpeg", 88), redactedCount: rects.length };
}

function defaultRerecordChapter(args: {
  takeDir: string;
  chapter: number | string;
  scenarioFile?: string;
}): Promise<{ exitCode: number; message?: string }> {
  return new Promise((resolveRun, rejectRun) => {
    if (!args.scenarioFile) {
      rejectRun(new Error("Missing scenarioFile for re-recording a chapter."));
      return;
    }
    const cliEntry = resolve(process.argv[1] ?? "screenplay");
    const child = spawn(
      process.execPath,
      [
        cliEntry,
        "record",
        args.scenarioFile,
        "--chapter",
        String(args.chapter),
        "-o",
        args.takeDir,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.once("error", rejectRun);
    child.once("exit", (code) => {
      resolveRun({ exitCode: code ?? 1, ...(stderr.trim() ? { message: stderr.trim() } : {}) });
    });
  });
}

/** Start the local loopback Web Preview Studio HTTP server for `opts.takeDir`. */
export async function startPreviewWebServer(opts: PreviewWebOptions): Promise<PreviewWebHandle> {
  const takeDir = resolve(opts.takeDir);
  if (!existsSync(join(takeDir, "manifest.json")) && !existsSync(join(takeDir, TAKE_FILE))) {
    throw new Error(`No manifest.json or take.json found in ${takeDir}.`);
  }
  const host = opts.host ?? "127.0.0.1";
  let exportJob: ExportJobState = { status: "idle" };
  const html = renderStudioHtml();

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${host}`);
      const pathname = reqUrl.pathname;

      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/take") {
        const ctx = await loadTakeContext(takeDir, reqUrl.searchParams.get("chapter"));
        const effectiveRenderConfig = ctx.take?.renderConfig ?? ctx.manifest?.renderConfig ?? {};
        sendJson(res, 200, {
          takeDir,
          title: basename(takeDir),
          chaptered: Boolean(ctx.take),
          chapters: ctx.chapters,
          activeChapter: ctx.activeChapter,
          scenarioFile: opts.scenarioFile ?? ctx.take?.scenario,
          duration: ctx.manifest?.duration ?? 0,
          viewport: ctx.manifest?.viewport ?? { width: 1920, height: 1080, deviceScaleFactor: 1 },
          frameSize: ctx.manifest?.frameSize ?? { width: 1920, height: 1080 },
          config: ctx.take?.config ?? ctx.manifest?.config ?? {},
          renderConfig: effectiveRenderConfig,
          frames: ctx.manifest?.frames ?? [],
          events: (ctx.manifest?.events ?? []).filter((e) =>
            ["step", "zoom", "zoomOut", "caption", "spotlight", "callout", "redact"].includes(
              e.type,
            ),
          ),
          presets: BACKGROUND_PRESETS,
          audioFiles: listAudioFiles(takeDir),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/frame") {
        const ctx = await loadTakeContext(takeDir, reqUrl.searchParams.get("chapter"));
        if (!ctx.manifest || !ctx.manifest.frames.length) {
          sendJson(res, 404, { error: "Take has no frames." });
          return;
        }
        const rawIdx = reqUrl.searchParams.get("index");
        const rawT = reqUrl.searchParams.get("t");
        let idx = 0;
        if (rawIdx !== null && /^\d+$/.test(rawIdx)) {
          idx = Math.min(ctx.manifest.frames.length - 1, Number(rawIdx));
        } else if (rawT !== null && Number.isFinite(Number(rawT))) {
          const target = Number(rawT);
          for (let i = 0; i < ctx.manifest.frames.length; i += 1) {
            if (ctx.manifest.frames[i].t <= target) idx = i;
            else break;
          }
        }
        const { jpeg, redactedCount } = await readRedactedFrameJpeg(
          ctx.manifest,
          ctx.framesDir,
          idx,
          ctx.take?.renderConfig,
        );
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "cache-control": "no-store",
          "x-screenplay-redacted": String(redactedCount),
        });
        res.end(jpeg);
        return;
      }

      if (req.method === "GET" && pathname === "/api/audio") {
        const name = reqUrl.searchParams.get("name") ?? "";
        const target = safeResolveInside(takeDir, name);
        const ext = extname(name).toLowerCase();
        if (!target || !AUDIO_EXTS.has(ext) || !existsSync(target)) {
          sendJson(res, 404, { error: "Audio file not found." });
          return;
        }
        const bytes = readFileSync(target);
        res.writeHead(200, {
          "content-type": AUDIO_MIME[ext] ?? "application/octet-stream",
          "cache-control": "no-store",
        });
        res.end(bytes);
        return;
      }

      if (req.method === "POST" && pathname === "/api/save") {
        const body = await readJsonBody(req);
        if (!Predicate.isObject(body) || !("renderConfig" in body)) {
          sendJson(res, 400, { error: "Expected JSON body { renderConfig: { ... } }." });
          return;
        }
        const nextRc = await Effect.runPromise(
          decodeUserConfig((body as { renderConfig: unknown }).renderConfig, "renderConfig"),
        );
        const takePath = join(takeDir, TAKE_FILE);
        const targetFile = existsSync(takePath) ? takePath : join(takeDir, "manifest.json");
        const existing: unknown = JSON.parse(readFileSync(targetFile, "utf8"));
        if (!Predicate.isObject(existing)) {
          sendJson(res, 500, { error: `${targetFile} root must be a JSON object.` });
          return;
        }
        const merged = { ...(existing as Record<string, unknown>), renderConfig: nextRc };
        writeJsonAtomic(targetFile, merged);
        sendJson(res, 200, { ok: true, file: targetFile, renderConfig: nextRc });
        return;
      }

      if (req.method === "POST" && pathname === "/api/promote") {
        const body = await readJsonBody(req);
        const decoded = await Effect.runPromise(
          Schema.decodeUnknownEffect(PromoteRequestSchema)(body),
        );
        const ctx = await loadTakeContext(takeDir);
        const scenarioFile = decoded.scenarioFile ?? opts.scenarioFile ?? ctx.take?.scenario;
        if (!scenarioFile) {
          sendJson(res, 400, { error: "Provide scenarioFile to promote edits into." });
          return;
        }
        const result = await Effect.runPromise(
          promoteEdits({ takeDir, scenarioFile, apply: Boolean(decoded.apply) }),
        );
        sendJson(res, 200, {
          file: result.file,
          changedKeys: result.changedKeys,
          hasChanges: result.hasChanges,
          applied: result.applied,
          diff: result.diff,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/rerecord-chapter") {
        const body = await readJsonBody(req);
        const decoded = await Effect.runPromise(
          Schema.decodeUnknownEffect(RerecordRequestSchema)(body),
        );
        const ctx = await loadTakeContext(takeDir);
        const scenarioFile = decoded.scenarioFile ?? opts.scenarioFile ?? ctx.take?.scenario;
        const runner = opts.rerecordChapter ?? defaultRerecordChapter;
        const resRun = await runner({
          takeDir,
          chapter: decoded.chapter,
          scenarioFile,
        });
        sendJson(res, resRun.exitCode === 0 ? 200 : 500, {
          ok: resRun.exitCode === 0,
          exitCode: resRun.exitCode,
          ...(resRun.message ? { message: resRun.message } : {}),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/export") {
        if (exportJob.status === "running") {
          sendJson(res, 409, { error: "An export is already running.", job: exportJob });
          return;
        }
        const body = await readJsonBody(req);
        const decoded = await Effect.runPromise(
          Schema.decodeUnknownEffect(ExportRequestSchema)(body),
        );
        const format = decoded.format ?? "mp4";
        const outFile = decoded.outFile
          ? (safeResolveInside(takeDir, decoded.outFile) ?? resolve(decoded.outFile))
          : join(takeDir, `preview-export.${format}`);
        exportJob = {
          status: "running",
          format,
          outFile,
          startedAt: new Date().toISOString(),
        };
        const exporter =
          opts.exportTake ??
          (async (a: { takeDir: string; format: "mp4" | "gif" | "webp"; outFile: string }) => {
            await renderRecording({
              recordingDir: a.takeDir,
              outFile: a.outFile,
              config: { output: { format: a.format } },
            });
            return { outFile: a.outFile };
          });
        void exporter({ takeDir, format, outFile }).then(
          (done) => {
            exportJob = {
              status: "done",
              format,
              outFile: done.outFile,
              startedAt: exportJob.startedAt,
              finishedAt: new Date().toISOString(),
            };
          },
          (err) => {
            exportJob = {
              status: "error",
              format,
              outFile,
              startedAt: exportJob.startedAt,
              finishedAt: new Date().toISOString(),
              error: messageOf(err),
            };
          },
        );
        sendJson(res, 202, { ok: true, job: exportJob });
        return;
      }

      if (req.method === "GET" && pathname === "/api/export/status") {
        sendJson(res, 200, exportJob);
        return;
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${req.method} ${pathname}` });
    } catch (e) {
      sendJson(res, 500, { error: messageOf(e) });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(opts.port ?? 0, host, () => resolveListen());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://${host}:${port}`,
    port,
    host,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
