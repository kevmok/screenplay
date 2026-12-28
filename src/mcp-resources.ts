import { createHash, randomUUID } from "node:crypto";
import { lstatSync, renameSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { McpSchema } from "effect/ai";
import { resolveConfig } from "./config.js";
import { messageOf } from "./errors.js";
import type { UserScenarioConfig } from "./types.js";

const fileExists = (file: string) => lstatSync(file, { throwIfNoEntry: false })?.isFile();
const known =
  /^(?:manifest\.json|take\.json|steps\.jpg|keyframes\.jpg|preview-sheet\.jpg|frame-(?:ch\d+-)?[\d.e+-]+s\.png)$/;
const keyframeSheet = (dir: string) =>
  ["keyframes.jpg", "output-keyframes.jpg", "draft-keyframes.jpg"]
    .map((name) => join(dir, name))
    .find(fileExists);
const component = (name: string) => name !== "." && name !== ".." && !/[/\\\0]/.test(name);

export const takeTemplate = new McpSchema.ResourceTemplate({
  name: "Screenplay take",
  uriTemplate: "screenplay://take/{takeName}/{artifact}",
  description:
    "Read manifest.json, take.json, steps.jpg, keyframes.jpg, warnings or a frame by the URI returned in resources.",
});

/** Never interpret a client-supplied path as a filename. Nonstandard locations (such as
 * a keyframe sheet next to an explicit --out) must come from this server's own tool results. */
export class TakeResources {
  private readonly takes = new Map<string, string>();
  private readonly files = new Map<string, string>();
  private readonly warnings = new Map<string, readonly string[]>();

  constructor(private readonly root = resolve("recordings")) {}

  view(file: string) {
    if (!fileExists(file)) return [];
    const uri = `screenplay://take/${encodeURIComponent(basename(dirname(file)))}/${encodeURIComponent(basename(file))}`;
    this.files.set(uri, realpathSync(file));
    return [uri];
  }

  publish(dir: string, warnings?: readonly string[], images: readonly (string | undefined)[] = []) {
    dir = resolve(dir);
    const name = basename(dir);
    const id =
      resolve(this.root, name) === dir
        ? name
        : `${name}-${createHash("sha256").update(dir).digest("hex").slice(0, 10)}`;
    this.takes.set(id, realpathSync(dir));
    if (warnings) this.warnings.set(id, warnings);
    const base = `screenplay://take/${encodeURIComponent(id)}/`;
    const resources = new Set<string>();
    const add = (artifact: string, file: string) => {
      if (!fileExists(file)) return;
      const uri = base + encodeURIComponent(artifact);
      this.files.set(uri, realpathSync(file));
      resources.add(uri);
    };
    for (const file of ["manifest.json", "take.json", "steps.jpg"]) add(file, join(dir, file));
    const sheet = keyframeSheet(dir);
    if (sheet) add("keyframes.jpg", sheet);
    resources.add(base + "warnings");
    let keys = 0;
    let steps = 0;
    for (const file of images) {
      if (!file) continue;
      const artifact = basename(file);
      if (artifact.endsWith("keyframes.jpg"))
        add(++keys === 1 ? "keyframes.jpg" : `keyframes-${keys}.jpg`, file);
      else if (artifact === "steps.jpg" || artifact === "contact-sheet.jpg")
        add(++steps === 1 ? "steps.jpg" : `steps-${steps}.jpg`, file);
      else add(artifact, file);
    }
    return [...resources];
  }

  read(uri: string): Effect.Effect<McpSchema.ReadResourceResult, McpSchema.InvalidParams> {
    return Effect.try({
      try: () => {
        const match = /^screenplay:\/\/take\/([^/?#]+)\/([^/?#]+)$/.exec(uri);
        const id = decodeURIComponent(match?.[1] ?? "");
        const artifact = decodeURIComponent(match?.[2] ?? "");
        const missing = new McpSchema.InvalidParams({ message: `Unknown take resource: ${uri}` });
        if (!id || !component(id) || !component(artifact)) throw missing;
        const dir = this.takes.get(id) ?? join(this.root, id);
        if (
          !this.files.has(uri) &&
          !this.takes.has(id) &&
          (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
            !["manifest.json", "take.json"].some((name) => fileExists(join(dir, name))))
        )
          throw missing;
        if (artifact === "warnings")
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(this.warnings.get(id) ?? []),
              },
            ],
          };
        const published = this.files.get(uri);
        const file =
          published ??
          (artifact === "keyframes.jpg"
            ? keyframeSheet(dir)
            : known.test(artifact)
              ? join(dir, artifact)
              : undefined);
        if (!file || !fileExists(file)) throw missing;
        if (published && realpathSync(file) !== published) throw missing;
        if (!published && this.takes.has(id) && realpathSync(dir) !== dir) throw missing;
        if (artifact.endsWith(".json"))
          return {
            contents: [{ uri, mimeType: "application/json", text: readFileSync(file, "utf8") }],
          };
        return {
          contents: [
            {
              uri,
              mimeType: artifact.endsWith(".png") ? "image/png" : "image/jpeg",
              blob: readFileSync(file),
            },
          ],
        };
      },
      catch: (cause) => new McpSchema.InvalidParams({ message: messageOf(cause) }),
    });
  }
}

/** Only publish a masked still. A failed take may have no playable timeline or a broken
 * edit, so inspect the source frame directly, using the same redactions as the step sheet. */
export const failureFrame = Effect.fn("Mcp.failureFrame")(function* (
  dir: string,
  sourceFrame?: string,
  config?: UserScenarioConfig,
) {
  const [
    { readManifest, sanitizeLookForSave },
    { readTake },
    { planRedactions },
    { redactJpeg },
    { nativeCanvas },
    { readLayoutLog },
  ] = yield* Effect.promise(() =>
    Promise.all([
      import("./compositor/render.js"),
      import("./schema/take.js"),
      import("./compositor/redact.js"),
      import("./compositor/redact-pixels.js"),
      import("./compositor/canvas.js"),
      import("./layout-log.js"),
    ]),
  );
  const take = yield* readTake(dir);
  const chapter = take?.chapters.find(
    (c) =>
      c.dir &&
      (sourceFrame
        ? sourceFrame.startsWith(c.dir.replaceAll("\\", "/") + "/frames/")
        : c.status === "failed"),
  )?.dir;
  if (take && (!chapter || !chapter.split(/[/\\]/).every(component))) return;
  const source = chapter ? join(dir, chapter) : dir;
  const path = join(source, "manifest.json");
  if (!fileExists(path)) return;
  const { manifest } = yield* readManifest(path);
  const frame = sourceFrame
    ? manifest.frames.find((f) => f.file === basename(sourceFrame))
    : manifest.frames.at(-1);
  if (!frame || !component(frame.file)) return;
  const file = join(source, "frames", frame.file);
  if (
    !fileExists(file) ||
    dirname(realpathSync(file)) !== join(realpathSync(dir), ...(chapter ? [chapter] : []), "frames")
  )
    return;
  const cfg = resolveConfig(
    manifest.config,
    sanitizeLookForSave(manifest.renderConfig ?? {}),
    sanitizeLookForSave(take?.renderConfig ?? {}),
    sanitizeLookForSave(config ?? {}),
  );
  const layout = yield* readLayoutLog(source);
  const masks = planRedactions(manifest, cfg, layout);
  const rects = masks.at(frame.t, frame.t);
  if (!sourceFrame && frame.t !== manifest.duration)
    rects.push(...masks.at(frame.t, manifest.duration));
  const raw = readFileSync(file);
  if (
    !raw.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) &&
    !raw.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
  )
    return;
  const jpeg = redactJpeg(yield* nativeCanvas, raw, rects, manifest.viewport.width);
  const output = join(dir, jpeg[0] === 0x89 ? "failure.png" : "failure.jpg");
  const tmp = `${output}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, jpeg, { flag: "wx", mode: 0o600 });
    renameSync(tmp, output);
  } finally {
    rmSync(tmp, { force: true });
  }
  return output;
});
