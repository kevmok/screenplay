import { randomUUID } from "node:crypto";
import { basename, join, resolve, sep } from "node:path";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { Effect, Schema } from "effect";
import { CaptureError, RenderError } from "../errors.js";
import { resolveConfig } from "../config.js";
import { planRedactions } from "../compositor/redact.js";
import { LAYOUT_FILE, readLayoutLog, type LayoutLog } from "../layout-log.js";
import { RecordingManifest } from "../schema/manifest.js";
import { readTake } from "../schema/take.js";
import type { ScenarioConfig } from "../types.js";
import { autoConfig, createScanner, scanUrl } from "./auto-pii.js";

const REPORT = "redactions.report.json";
interface Finding {
  id: string;
  count: number;
  frameRanges: [number, number][];
}
function write(path: string, text: string | Buffer) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, path);
}
export function redactionReport(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
) {
  const active = new Set<string>();
  const matches = new Map<string, Finding>();
  const add = (id: string, count: number) => {
    active.add(id);
    const finding = matches.get(id) ?? { id, count: 0, frameRanges: [] };
    finding.count += count;
    matches.set(id, finding);
    return finding;
  };
  const auto = autoConfig(cfg);
  const detector = createScanner(auto ?? false);
  for (const id of detector.ids) active.add(id);
  const r = cfg.redact;
  if (r && !Array.isArray(r)) r.boxes?.forEach((_, i) => active.add("box." + i));
  for (const e of manifest.events) {
    if (e.type === "privacy" && (detector.ids.includes(e.id) || e.id.startsWith("substitute.")))
      add(e.id, e.count);
    if (e.type === "redact" && r !== false) active.add(e.id.replace(/^auto\./, ""));
    if (e.type === "url" && auto) for (const m of scanUrl(e.url, detector.scan)) add(m.id, 1);
  }
  if (auto && layout) {
    const seen = new Set<string>();
    for (const snapshot of layout.snapshots)
      for (const el of snapshot.elements) {
        if (seen.has(el.name)) continue;
        seen.add(el.name);
        for (const m of detector.scan(el.name)) add(m.id, 1);
      }
  }
  const changes = manifest.events
    .filter((e) => e.type === "privacy" && e.replaced !== undefined)
    .sort((a, b) => a.t - b.t);
  const present = new Set<string>();
  let cursor = 0;
  const plan = planRedactions(manifest, cfg, layout);
  if (plan.count || changes.length)
    for (const [i, f] of manifest.frames.entries()) {
      const next = manifest.frames[i + 1]?.t ?? manifest.duration;
      const cover = (id: string) => {
        const finding = add(id, matches.has(id) ? 0 : 1);
        const last = finding.frameRanges.at(-1);
        if (last && last[1] >= i - 1) last[1] = i;
        else finding.frameRanges.push([i, i]);
      };
      while (cursor < changes.length && changes[cursor].t <= f.t + 1) {
        const e = changes[cursor++];
        if (e.type === "privacy") {
          if (e.replaced) present.add(e.id);
          else present.delete(e.id);
        }
      }
      for (const id of present) cover(id);
      plan.at(f.t, f.t, (key) => cover(key.replace(/^(?:auto|layout)\./, "")), next);
    }
  return {
    activeRules: [...active],
    matches: [...matches.values()],
    rawFramesRedacted: manifest.rawFramesRedacted ?? false,
  };
}

const io = <A>(dir: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      cause instanceof RenderError
        ? cause
        : new RenderError({
            message: "Could not read or write privacy data in " + dir,
            recording: dir,
          }),
  });
export const auditTake = Effect.fnUntraced(function* (
  dir: string,
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null,
  log: (s: string) => void,
) {
  const report = redactionReport(manifest, cfg, layout);
  yield* io(dir, () => write(join(dir, REPORT), JSON.stringify(report, null, 2)));
  const auto = autoConfig(cfg);
  if (auto?.mode === "fail" || auto?.mode === "warn") {
    const ids = new Set(createScanner(auto).ids);
    for (const match of report.matches)
      if (ids.has(match.id)) {
        const message = "Privacy rule matched: " + match.id;
        if (auto.mode === "fail") return yield* new RenderError({ message, recording: dir });
        log(message);
      }
  }
  return report;
});
export const auditRecording = Effect.fnUntraced(function* (
  dir: string,
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  log: (s: string) => void,
) {
  const layout = autoConfig(cfg) ? yield* readLayoutLog(dir) : null;
  yield* auditTake(dir, manifest, cfg, layout, log).pipe(
    Effect.mapError((e) => new CaptureError({ message: e.message })),
  );
});

const parseManifest = Schema.decodeUnknownSync(Schema.fromJsonString(RecordingManifest));
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const burn = Effect.fnUntraced(function* (dir: string, look?: ScenarioConfig) {
  const path = join(dir, "manifest.json");
  const manifest = yield* io(dir, () => parseManifest(readFileSync(path, "utf8")));
  const cfg = look ?? resolveConfig(manifest.config, manifest.renderConfig);
  const layout = yield* readLayoutLog(dir);
  const plan = planRedactions(manifest, cfg, layout);
  const auto = autoConfig(cfg);
  const detector = createScanner(auto ?? false);
  const report = yield* auditTake(dir, manifest, cfg, layout, () => {});
  if (auto?.mode === "warn" && report.matches.some((m) => detector.ids.includes(m.id)))
    return yield* new RenderError({
      message: "Warn-only matches have no masks. Record with blur before sharing.",
      recording: dir,
    });
  const native = yield* Effect.promise(() => import("@napi-rs/canvas"));
  yield* io(dir, () => {
    const frames = join(dir, "frames");
    const files = new Set(manifest.frames.map((f) => f.file));
    if (lstatSync(frames).isSymbolicLink() || readdirSync(frames).some((f) => !files.has(f)))
      throw new RenderError({ message: "Unexpected files in frames." });
    for (const f of manifest.frames) {
      const file = join(frames, f.file);
      if (basename(f.file) !== f.file || !lstatSync(file).isFile())
        throw new RenderError({ message: "Unsafe frame path." });
    }
    for (const [i, f] of manifest.frames.entries()) {
      const rects = plan.at(f.t, f.t, undefined, manifest.frames[i + 1]?.t ?? manifest.duration);
      if (!rects.length) continue;
      const file = join(frames, f.file);
      const img = new native.Image();
      img.src = readFileSync(file);
      const canvas = native.createCanvas(img.width, img.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      ctx.fillStyle = "#242424";
      const k = img.width / manifest.viewport.width;
      for (const r of rects)
        ctx.fillRect(
          Math.floor(r.x * k),
          Math.floor(r.y * k),
          Math.ceil(r.width * k) + 1,
          Math.ceil(r.height * k) + 1,
        );
      write(
        file,
        /\.png$/i.test(file) ? canvas.toBuffer("image/png") : canvas.toBuffer("image/jpeg", 95),
      );
    }
    // Gone entries repeat names, and a selector can come and go between snapshots.
    // With explicit masks there is no reliable reverse mapping: remove all name strings.
    const manual =
      manifest.events.some((e) => e.type === "redact" && !e.id.startsWith("auto.")) ||
      !!(cfg.redact && !Array.isArray(cfg.redact) && cfg.redact.boxes?.length);
    const scrub = (value: string) => (scanUrl(value, detector.scan).length ? "[redacted]" : value);
    if (layout) {
      const file = join(dir, LAYOUT_FILE);
      const names = new Map<string, string>();
      const lines = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) =>
          JSON.stringify(parseJson(line), (key, v: unknown) => {
            if (typeof v !== "string") return v;
            if (key === "1" && (manual || scrub(v) !== v)) {
              if (!names.has(v)) names.set(v, "[redacted " + (names.size + 1) + "]");
              return names.get(v);
            }
            return scrub(v);
          }),
        );
      write(file, lines.join("\n") + "\n");
    }
    const events = manifest.events.map((event) => {
      if (event.type === "url") return { ...event, url: manual ? "[redacted]" : scrub(event.url) };
      if (event.type === "redact") return { ...event, target: "[redacted]" };
      if (event.type === "step" && event.detail)
        return { ...event, detail: manual ? "[redacted]" : scrub(event.detail) };
      if (event.type === "idle")
        return { ...event, reason: manual ? "[redacted]" : scrub(event.reason) };
      if ((event.type === "caption" || event.type === "say") && event.text)
        return { ...event, text: scrub(event.text) };
      return event;
    });
    write(path, JSON.stringify({ ...manifest, events, rawFramesRedacted: true }, null, 2));
    write(join(dir, REPORT), JSON.stringify({ ...report, rawFramesRedacted: true }, null, 2));
  });
  return { ...report, rawFramesRedacted: true };
});
export const sanitize = Effect.fn("Privacy.sanitize")(function* (dir: string) {
  const take = yield* readTake(dir);
  if (!take) return [yield* burn(dir)];
  const root = yield* io(dir, () => realpathSync(resolve(dir)));
  const reports = [];
  for (const chapter of take.chapters)
    if (chapter.dir) {
      const child = yield* io(root, () => realpathSync(join(root, chapter.dir!)));
      if (!child.startsWith(root + sep))
        return yield* new RenderError({ message: "Invalid chapter folder.", recording: dir });
      reports.push(yield* burn(child, resolveConfig(take.config, take.renderConfig)));
    }
  return reports;
});
export function sanitizeTake(dir: string) {
  return Effect.runPromise(sanitize(dir));
}
