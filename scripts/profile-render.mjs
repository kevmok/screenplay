/**
 * Where a render's time goes. Renders each take to each format a few times from the build in
 * dist/ (run `bun run build` first), then reports the median wall time, the output frame rate,
 * and the workers' time per output frame split into decoding source frames, drawing, and making
 * the encoder's pixels (I420 for a video, an RGBA copy for a GIF). Encode wait is the wall time
 * the encoder adds: the full render less a render that draws every frame and throws it away.
 *
 *   node scripts/profile-render.mjs <take>... [--formats mp4,gif] [--runs 3] [--draft] [--out dir]
 *
 * --draft renders drafts (draft.mp4) instead, so the formats are ignored.
 *
 * The takes are only read: the files go to --out (default a folder in the system's temp
 * directory), and no look is saved.
 */
import { readFileSync, mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { cpus, loadavg, tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { Effect, Stream } from "effect";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { renderRecording, planRender, nativeFrames } from "../dist/compositor/render.js";
import { emptyStats } from "../dist/compositor/native-worker.js";
import { draftDrawing, gifDrawing } from "../dist/compositor/outputs.js";
import { resolveConfig } from "../dist/config.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    formats: { type: "string", default: "mp4,gif" },
    runs: { type: "string", default: "3" },
    draft: { type: "boolean", default: false },
    out: { type: "string", default: join(tmpdir(), "screenplay-profile") },
  },
});
if (!positionals.length) {
  console.error(
    "Usage: node scripts/profile-render.mjs <take>... [--formats mp4,gif] [--runs 3] [--draft] [--out dir]",
  );
  process.exit(2);
}
const runs = Number(values.runs);
const formats = values.draft ? ["mp4"] : values.formats.split(",");
mkdirSync(values.out, { recursive: true });

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** The frames a render of this take and format draws, drawn and dropped, with no encoder. */
async function drawOnly(take, format, stats) {
  const manifest = JSON.parse(readFileSync(join(take, "manifest.json"), "utf8"));
  const chosen = resolveConfig(manifest.config, manifest.renderConfig, { output: { format } });
  const cfg = values.draft ? draftDrawing(chosen) : format === "gif" ? gifDrawing(chosen) : chosen;
  const bg = cfg.frame.background;
  const background =
    typeof bg === "object" ? { image: resolve(bg.image), fit: bg.fit } : { css: bg };
  const plan = planRender(manifest, cfg);
  const workers = cfg.output.workers ?? Math.min(6, cpus().length - 2);
  const pixels = format === "gif" ? "rgba" : "yuv420p";
  const stream = nativeFrames(
    plan.instructions,
    { setup: plan.setup, framesDir: join(take, "frames"), background, pixels },
    workers,
    stats,
  );
  await Effect.runPromise(
    Stream.runDrain(stream).pipe(Effect.provide(NodeWorkerPlatform.layerPlatform)),
  );
  return plan.instructions.length;
}

const rows = [];
for (const takeArg of positionals) {
  const take = resolve(takeArg);
  for (const format of formats) {
    const full = [],
      bare = [],
      split = [];
    let frames = 0,
      drawn = 0,
      decoded = 0;
    for (let run = 0; run < runs; run++) {
      const profile = emptyStats();
      const t = performance.now();
      const res = await renderRecording({
        recordingDir: take,
        outFile: join(values.out, `${basename(take)}${values.draft ? "-draft" : ""}.${format}`),
        contactSheet: false,
        draft: values.draft,
        profile,
      });
      full.push(performance.now() - t);
      frames = res.frames;
      drawn = profile.drawn;
      decoded = profile.decoded;
      split.push(profile);
      const t2 = performance.now();
      await drawOnly(take, format, emptyStats());
      bare.push(performance.now() - t2);
    }
    const per = (key) => median(split.map((s) => s[key])) / frames;
    rows.push({
      take: basename(take),
      format: values.draft ? "draft" : format,
      frames,
      drawn,
      decoded,
      wall: median(full) / 1000,
      fps: frames / (median(full) / 1000),
      decode: per("decodeMs"),
      draw: per("drawMs"),
      pixels: per("pixelsMs"),
      encodeWait: Math.max(0, median(full) - median(bare)) / 1000,
      drawWall: median(bare) / 1000,
    });
  }
}

const load = loadavg()
  .map((l) => l.toFixed(2))
  .join(" ");
console.log(
  `\nMedian of ${runs} runs. Load averages after: ${load}. Worker ms are per output frame, summed over the workers.\n`,
);
console.log(
  "| take | format | frames (drawn, decoded) | wall s | fps | decode ms | draw ms | pixels ms | draw-only wall s | encode wait s |",
);
console.log("|---|---|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  console.log(
    `| ${r.take} | ${r.format} | ${r.frames} (${r.drawn}, ${r.decoded}) | ${r.wall.toFixed(2)} | ${r.fps.toFixed(0)} | ${r.decode.toFixed(2)} | ${r.draw.toFixed(2)} | ${r.pixels.toFixed(2)} | ${r.drawWall.toFixed(2)} | ${r.encodeWait.toFixed(2)} |`,
  );
}
process.exit(0);
