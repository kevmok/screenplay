#!/usr/bin/env node
// The footage builder. It cuts a video's takes into one base footage file by the video's edit list,
// and writes timeline.json with each segment's time in the footage.
//
// Usage, from the videos workspace:
//   node _shared/footage/build.mjs <edit-list.json> [--out <folder>] [--takes <folder>] [--edit <folder>] [--plan]
// A video's edit/scripts/build-footage.mjs runs it with the video's own edit list.
//
// Paths, for an edit list at <video>/edit/scripts/edit-list.json:
//   takes      <video>/record/recordings/, where the edit list's take paths start (--takes changes it)
//   footage    <video>/edit/assets/footage/base.mp4, with the builder's cache/ beside it
//   timeline   <video>/edit/timeline.json
//   --edit     the edit folder, when the edit list isn't in <edit folder>/scripts/
//   --out      writes base.mp4, timeline.json, and cache/ to that folder instead, for a regression rebuild
//   --plan     prints the timeline it would write, and runs nothing
//
// The edit list, in JSON. Keys that start with "_" are notes, and the builder skips them.
//   takes      { "<take>": "<take's video, from the takes folder>" }
//   blurs      { "<take>": [[x, y, width, height, from, to], ...] }: boxes in the take's frame pixels and
//              its own seconds. A take with boxes gets a blurred copy, and its segments cut from that.
//   segments   [{ id, take, in, out, speed, dur, hold, fade, note }, ...], in playing order:
//                in, out   the take's own seconds
//                speed     plays it faster (2) or slower (0.5); the default is 1
//                dur       squeezes the segment to that many seconds, instead of speed
//                hold      freezes its last frame for that many seconds
//                fade      crossfades from the previous segment over that many seconds; without it, a cut
//                note      what the segment shows, copied into timeline.json
//
// timeline.json: { duration, segments: [{ id, take, start, end, takeIn, takeOut, note }] }, in seconds of
// the footage. A crossfaded segment starts where its fade begins.
//
// 1. Blurs are baked into copies of the takes that have boxes.
// 2. Each segment is cut from its take, sped up or frozen, and encoded at 60 fps.
// 3. Segments join with a crossfade when they have "fade", or a straight cut when they don't.
// Needs ffmpeg and ffprobe on the PATH.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const FPS = 60;
const USAGE =
  "Usage: node _shared/footage/build.mjs <edit-list.json> [--out <folder>] [--takes <folder>] [--edit <folder>] [--plan]";
const r3 = (n) => Math.round(n * 1000) / 1000;

class UsageError extends Error {}
const fail = (message) => {
  throw new UsageError(message);
};

/**
 * Reads and checks an edit list.
 * @param {string} file
 * @returns {{ takes: Record<string, string>, blurs: Record<string, number[][]>, segments: any[] }}
 */
export function readEditList(file) {
  let edit;
  try {
    edit = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`Can't read the edit list ${file}: ${error.message}`);
  }
  const withoutNotes = (object) =>
    Object.fromEntries(Object.entries(object ?? {}).filter(([key]) => !key.startsWith("_")));
  const takes = withoutNotes(edit.takes);
  const blurs = withoutNotes(edit.blurs);
  const segments = edit.segments;
  if (!Object.keys(takes).length) fail(`${file} lists no takes.`);
  if (!Array.isArray(segments) || !segments.length) fail(`${file} lists no segments.`);
  for (const [take, boxes] of Object.entries(blurs)) {
    if (!takes[take]) fail(`blurs names take "${take}", which isn't in takes.`);
    for (const box of boxes) {
      if (!Array.isArray(box) || box.length !== 6 || !box.every(Number.isFinite))
        fail(`take ${take}: each blur box is [x, y, width, height, from, to].`);
    }
  }
  const ids = new Set();
  for (const [i, s] of segments.entries()) {
    const name = s.id ?? `segment ${i + 1}`;
    if (!s.id) fail(`${name} has no id.`);
    if (ids.has(s.id)) fail(`Two segments are named "${s.id}".`);
    ids.add(s.id);
    if (!takes[s.take]) fail(`${name}: take "${s.take}" isn't in takes.`);
    if (!Number.isFinite(s.in) || !Number.isFinite(s.out) || s.out <= s.in)
      fail(`${name}: in and out are the take's seconds, with out after in.`);
    for (const key of ["speed", "dur"]) {
      if (s[key] !== undefined && !(Number.isFinite(s[key]) && s[key] > 0))
        fail(`${name}: ${key} must be a number above 0.`);
    }
    for (const key of ["hold", "fade"]) {
      if (s[key] !== undefined && !(Number.isFinite(s[key]) && s[key] >= 0))
        fail(`${name}: ${key} must be a number of seconds.`);
    }
  }
  return { takes, blurs, segments };
}

/**
 * Where a build reads and writes, from the edit list's place in the video folder.
 * @param {string} editList
 * @param {{ out?: string, takes?: string, edit?: string }} [options]
 * @returns {{ takes: string, cache: string, base: string, timeline: string }}
 */
export function paths(editList, options = {}) {
  const listDir = dirname(resolve(editList));
  const edit = options.edit
    ? resolve(options.edit)
    : basename(listDir) === "scripts"
      ? dirname(listDir)
      : listDir;
  const out = options.out ? resolve(options.out) : null;
  return {
    takes: options.takes ? resolve(options.takes) : join(edit, "../record/recordings"),
    cache: out ? join(out, "cache") : join(edit, "assets/footage/cache"),
    base: out ? join(out, "base.mp4") : join(edit, "assets/footage/base.mp4"),
    timeline: out ? join(out, "timeline.json") : join(edit, "timeline.json"),
  };
}

// Each segment's speed, length, start, and crossfade offset in the footage.
function layout(segments) {
  const cuts = segments.map((s) => {
    const length = s.out - s.in;
    const speed = s.dur ? length / s.dur : (s.speed ?? 1);
    return { ...s, speed, length: length / speed + (s.hold ?? 0) };
  });
  let length = cuts[0].length;
  cuts[0].start = 0;
  for (const s of cuts.slice(1)) {
    if (s.fade) {
      s.start = length - s.fade;
      s.offset = r3(length - s.fade);
      length += s.length - s.fade;
    } else {
      s.start = length;
      length += s.length;
    }
  }
  const timeline = {
    duration: r3(length),
    segments: cuts.map((s) => ({
      id: s.id,
      take: s.take,
      start: r3(s.start),
      end: r3(s.start + s.length),
      takeIn: s.in,
      takeOut: s.out,
      note: s.note,
    })),
  };
  return { cuts, timeline };
}

/**
 * The timeline an edit list gives, without running anything.
 * @param {any[]} segments the edit list's segments
 * @returns {{ duration: number, segments: any[] }} what build() writes to timeline.json
 */
export function plan(segments) {
  return layout(segments).timeline;
}

/**
 * Builds base.mp4 and timeline.json.
 * @param {string} editList path to the edit list
 * @param {{ out?: string, takes?: string, edit?: string }} [options]
 * @returns {{ duration: number, segments: any[] }} the timeline it wrote
 */
export function build(editList, options = {}) {
  const { takes, blurs, segments } = readEditList(editList);
  const where = paths(editList, options);
  const take = Object.fromEntries(
    Object.entries(takes).map(([id, file]) => [id, resolve(where.takes, file)]),
  );
  for (const [id, file] of Object.entries(take)) {
    if (!existsSync(file)) fail(`take ${id}: ${file} doesn't exist.`);
  }
  const { cuts, timeline } = layout(segments);
  const run = (args) =>
    execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "inherit" });
  mkdirSync(where.cache, { recursive: true });

  // 1. Blurred copies.
  const source = { ...take };
  for (const [id, boxes] of Object.entries(blurs)) {
    if (!boxes.length) continue;
    const out = join(where.cache, `take-${id}-blurred.mp4`);
    const parts = [
      `[0:v]split=${boxes.length + 1}[base]${boxes.map((_, i) => `[s${i}]`).join("")}`,
    ];
    let last = "base";
    boxes.forEach(([x, y, w, h, from, to], i) => {
      const lr = Math.max(2, Math.min(24, Math.floor(Math.min(w, h) / 2) - 1));
      const cr = Math.max(1, Math.floor(Math.min(w, h) / 4) - 1);
      parts.push(`[s${i}]crop=${w}:${h}:${x}:${y},boxblur=${lr}:3:${cr}:3[b${i}]`);
      parts.push(`[${last}][b${i}]overlay=${x}:${y}:enable='between(t,${from},${to})'[v${i}]`);
      last = `v${i}`;
    });
    run([
      "-i",
      take[id],
      "-filter_complex",
      parts.join(";"),
      "-map",
      `[${last}]`,
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "12",
      "-pix_fmt",
      "yuv420p",
      "-an",
      out,
    ]);
    source[id] = out;
    console.log(`blurred take ${id}: ${boxes.length} box(es)`);
  }

  // 2. Segments.
  const files = [];
  for (const [i, s] of cuts.entries()) {
    const out = join(where.cache, `seg-${String(i + 1).padStart(2, "0")}-${s.id}.mp4`);
    const vf = [`setpts=(PTS-STARTPTS)/${s.speed}`, `fps=${FPS}`];
    if (s.hold) vf.push(`tpad=stop_mode=clone:stop_duration=${s.hold}`);
    vf.push("format=yuv420p", "settb=AVTB");
    run([
      "-ss",
      String(s.in),
      "-t",
      String(s.out - s.in),
      "-i",
      source[s.take],
      "-vf",
      vf.join(","),
      "-an",
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "12",
      "-r",
      String(FPS),
      out,
    ]);
    files.push(out);
  }

  // 3. Join. Every input and every concat output gets the same 1/60 timebase, or xfade refuses to run.
  const TB = `fps=${FPS},settb=1/${FPS},format=yuv420p`;
  const graph = cuts.map((_, i) => `[${i}:v]${TB}[n${i}]`);
  let label = "[n0]";
  for (const [i, s] of cuts.entries()) {
    if (i === 0) continue;
    const next = `[j${i}]`;
    if (s.fade)
      graph.push(
        `${label}[n${i}]xfade=transition=fade:duration=${s.fade}:offset=${s.offset}${next}`,
      );
    else graph.push(`${label}[n${i}]concat=n=2:v=1:a=0,${TB}${next}`);
    label = next;
  }
  run([
    ...files.flatMap((f) => ["-i", f]),
    "-filter_complex",
    graph.join(";"),
    "-map",
    label,
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "14",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(FPS),
    "-g",
    String(FPS),
    "-movflags",
    "+faststart",
    "-an",
    where.base,
  ]);

  writeFileSync(where.timeline, JSON.stringify(timeline, null, 2) + "\n");
  const probed = execFileSync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=nw=1:nk=1",
    where.base,
  ])
    .toString()
    .trim();
  console.log(`base.mp4: ${probed} s (planned ${timeline.duration} s)`);
  for (const t of timeline.segments)
    console.log(`  ${t.start.toFixed(2).padStart(7)} – ${t.end.toFixed(2).padStart(7)}  ${t.id}`);
  return timeline;
}

/**
 * The command line.
 * @param {string[]} argv <edit-list.json> [--out <folder>] [--takes <folder>] [--edit <folder>] [--plan]
 * @returns {number} the exit code: 0 built or planned, 1 failed
 */
export function main(argv) {
  const options = {};
  const lists = [];
  let planOnly = false;
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === "-h" || arg === "--help") {
        console.log(USAGE);
        return 0;
      }
      if (arg === "--plan") planOnly = true;
      else if (["--out", "--takes", "--edit"].includes(arg)) {
        if (!argv[i + 1] || argv[i + 1].startsWith("--")) fail(`${arg} needs a folder.`);
        options[arg.slice(2)] = argv[++i];
      } else if (arg.startsWith("--")) fail(`Unknown option ${arg}.`);
      else lists.push(arg);
    }
    if (lists.length !== 1) fail("Give one edit list.");
    if (planOnly) console.log(JSON.stringify(plan(readEditList(lists[0]).segments), null, 2));
    else build(lists[0], options);
    return 0;
  } catch (error) {
    console.error(
      `✗ ${error.code === "ENOENT" ? `${error.path} isn't on the PATH. The footage builder needs ffmpeg and ffprobe.` : error.message}`,
    );
    if (error instanceof UsageError) console.error(USAGE);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
