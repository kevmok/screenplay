#!/usr/bin/env node
// Fits a video's picture to its AI voiceover. The voice keeps its own pace; the approved no-voiceover cut
// in edit/ is re-timed around it, scene by scene, into edit-ai-vo/, by a fit list the agent writes.
//
// Usage, from the videos workspace:
//   node _shared/voiceover/fit.mjs plan  <series>/<slug> [--stills]
//   node _shared/voiceover/fit.mjs apply <series>/<slug>
//
//   plan    prints each scene's slot in edit/ against its voice: the lead-in, the speech, the tail, and the
//           seconds to add or cut, with each segment in the scene as a hold, a sped stretch, a wait, or an
//           action. With no fit list yet, it writes a draft one that changes nothing. With a fit list, it
//           also previews the fit: each scene's new slot and tail, the new segments, each cue's window and
//           the words under it, and the checks apply runs. It writes nothing else.
//   --stills  also lists the still stretches in each segment's take (ffmpeg freezedetect): where a cut
//           inside the segment won't jump. Check their frames before cutting.
//   apply   writes edit-ai-vo/ from edit/ and the fit list. edit/ is never changed.
//
// Inputs: the talk track, <video>/plan/voiceover.md (its scenes and their "starts at M:SS" times in edit/);
// edit/scripts/edit-list.json, edit/index.html, and edit/overlays.json (or a hand-written
// edit/compositions/overlays.html); and the clips generate.mjs wrote, <video>/audio/ai-vo/scene-NN.* with
// scene-NN.alignment.json.
//
// The fit list, <video>/edit-ai-vo/scripts/fit-list.json. Keys that start with "_" are notes.
//   lead        seconds from a scene's start to its first word; default 0.3
//   tail        the gap to aim for from a scene's last word to the next scene's start; default 0.5. A scene
//               whose gap is under 0.25 s, or over tail + 0.5 s, is flagged.
//   words       optional: a transcript of the clips, { "<scene>": [{ "w", "s", "e" }, ...] } in each clip's
//               seconds, relative to the fit list, for clips without alignments. Otherwise word times come
//               from each clip's alignment, with the audio tags skipped and respellings matched back to
//               the script's words.
//   scenes      one entry per talk-track scene, in order:
//     scene       its number
//     start       where the scene starts on the new cut; its voice starts lead seconds later:
//                   "<segment id>"                    where that segment's first piece starts, or the
//                                                     middle of its crossfade in
//                   { "seg": "<id>", "take": 10.33 }  where that take second of the segment plays
//                   { "endcard": 0.15 }               seconds into the end card
//     lead, tail  this scene's own values
//     fit         one line on what changed, for the dashboard's table
//     segments    { "<edit/ segment id>": [span, ...] | "drop" }. A segment not named stays as it is. Spans
//                 replace the segment, in order; each is a piece of its take:
//                   from, to    take seconds. The first span's from defaults to the segment's in, the last
//                               span's to to its out, and each other from to the span before's to. A gap
//                               between spans is trimmed: a straight cut, or a crossfade with fade.
//                   speed, dur  plays the span faster (2) or slower (0.75), or squeezes it to dur seconds;
//                               1x without them, even when the segment was sped
//                   hold        freezes the span's last frame for that many seconds
//                   fade        crossfades into the span over that many seconds. The first span keeps the
//                               segment's own fade unless it sets one; 0 makes it a cut.
//                   note        what it shows; the first span defaults to the segment's note
//                 One span keeps the segment's id; several become <id>.1, <id>.2, and so on.
//     cues        { "<cue id>": { "start": pin, "end": pin } | "drop" }. Every cue in overlays.json follows
//                 its picture moment through the take time; a pin sets a time instead:
//                   { "words": "the phrase", "scene": 3, "edge": "end", "offset": -0.15 }
//                               where those words start in the voice (edge "end": where they end). scene
//                               defaults to the entry's own. The phrase matches the voice's words, then
//                               the script's.
//                   { "seg": "<new segment id>", "edge": "end", "offset": 0 }
//                               where that segment of the new cut starts (or ends)
//
// apply writes, in <video>/edit-ai-vo/, after copying each file of edit/ that edit-ai-vo/ lacks (all but
// assets/footage/, renders/, and snapshots/):
//   scripts/edit-list.json  edit/'s takes and blurs, with the re-timed segments
//   timeline.json           the footage builder's timeline for that edit list
//   overlays.json           edit/'s cues through the time map, then the pins, each closing before the end card
//                           if it did in edit/; and compositions/overlays.html from it, by _shared/tools/overlays.py
//   index.html              edit/'s, with the new footage length, end card start, and root length. The end card
//                           keeps its length, and its start as far before the footage's end as in edit/.
//   time-map.json           each edit/ segment's new pieces, each scene's old and new start, and each
//                           overlay's old and new times
//   voice-placement.json    each scene's clip, its trim to speech plus 80 ms, where it plays on the new cut,
//                           and its words' times there. mix.mjs reads it.
// A hand-written overlay layer, compositions/overlays.html with no overlays.json, isn't re-timed: apply
// copies it once and prints each clip's old and new times (pins included), to move by hand with their
// GSAP times. Then build the footage with edit-ai-vo/scripts/build-footage.mjs.
//
// The time map follows take times: an edit/ time goes to its segment's take second, then to the new piece
// of that segment that plays it. A time inside a hold keeps its distance from the hold's nearer end (up to
// 1 s), else its share of the hold; a time in trimmed footage goes to the join.
//
// Needs ffmpeg and ffprobe on the PATH, and python3 for the overlay generator.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WORKSPACE } from "../config.mjs";
import { plan as layout, readEditList } from "../footage/build.mjs";

const USAGE = "Usage: node _shared/voiceover/fit.mjs plan|apply <series>/<slug> [--stills]";
const HERE = dirname(fileURLToPath(import.meta.url));
const OVERLAYS_PY = join(HERE, "../tools/overlays.py");
const CLIPS = "audio/ai-vo";
const OUT = "edit-ai-vo";
const FIT_LIST = `${OUT}/scripts/fit-list.json`;
const DEFAULT_LEAD = 0.3;
const DEFAULT_TAIL = 0.5;
const TRIM = { silenceDb: -50, minSilence: 0.1, pad: 0.08, fade: 0.01 };
const ENDCARD_LEAD = 0.15;
const COPY_SKIP = ["assets/footage/", "renders/", "snapshots/"];
const GITIGNORE = "assets/footage/\nassets/audio/\nrenders/\nsnapshots/\n";
const HEADER =
  /^SCENE\s+(\d+):\s*(.*?)\s*(?:\((?:starts at\s+)?(\d+):(\d{2}(?:\.\d+)?)\b[^)]*\))?\s*$/;

const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
const num = (n) => String(r2(n));
const clock = (t) =>
  `${t < 0 ? "-" : ""}${Math.floor(Math.abs(t) / 60)}:${(Math.abs(t) % 60).toFixed(1).padStart(4, "0")}`;
const pad2 = (n) => String(n).padStart(2, "0");
const fail = (message) => {
  console.error(`fit: ${message}`);
  process.exit(1);
};
const shown = (path) => {
  const near = relative(process.cwd(), path) || ".";
  return near.startsWith("..") || isAbsolute(near) ? path : near;
};
const readJson = (file, what = "") => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`can't read ${what}${shown(file)}: ${error.message}`);
  }
};
const writeText = (file, text) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
};
const writeJson = (file, value) => writeText(file, JSON.stringify(value, null, 2) + "\n");
const notes = (object) => Object.entries(object ?? {}).filter(([key]) => !key.startsWith("_"));

// ---------- arguments ----------

function parseArgs(argv) {
  const options = { stills: false };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      const lines = readFileSync(fileURLToPath(import.meta.url), "utf8")
        .split("\n")
        .slice(1);
      console.log(
        lines
          .slice(
            0,
            lines.findIndex((l) => !l.startsWith("//")),
          )
          .map((l) => l.replace(/^\/\/ ?/, ""))
          .join("\n"),
      );
      process.exit(0);
    } else if (arg === "--stills") options.stills = true;
    else if (arg.startsWith("-")) fail(`unknown option ${arg}.\n${USAGE}`);
    else if (!options.mode) options.mode = arg;
    else if (!options.video) options.video = arg;
    else fail(`unexpected argument ${arg}.\n${USAGE}`);
  }
  if (!["plan", "apply"].includes(options.mode)) fail(`say plan or apply.\n${USAGE}`);
  if (!options.video) fail(`name the video folder, such as quick-tips/install-the-cli.\n${USAGE}`);
  return options;
}

function videoFolder(name) {
  for (const base of [process.cwd(), WORKSPACE]) {
    const folder = resolve(base, name);
    if (existsSync(join(folder, "plan/voiceover.md"))) return folder;
  }
  fail(
    `${name} has no plan/voiceover.md. Name the video folder from the videos workspace, such as quick-tips/install-the-cli.`,
  );
}

// ---------- talk track and clips ----------

const joinWords = (pieces) =>
  pieces
    .filter(Boolean)
    .reduce(
      (text, piece) =>
        !text ? piece : /^[,.;:!?)\]]/.test(piece) ? text + piece : `${text} ${piece}`,
      "",
    );

function readTalkTrack(file) {
  const md = readFileSync(file, "utf8");
  const block = [...md.matchAll(/```text[^\n]*\n([\s\S]*?)```/g)]
    .map((m) => m[1])
    .find((b) => /^SCENE\s+\d+:/m.test(b));
  if (!block)
    fail(
      `${shown(file)} has no \`\`\`text block with "SCENE N: TITLE (starts at M:SS, …)" headers.`,
    );
  const scenes = [];
  for (const line of block.split("\n")) {
    const header = line.match(HEADER);
    if (header)
      scenes.push({
        n: Number(header[1]),
        title: header[2].trim(),
        talkStart: header[3] ? Number(header[3]) * 60 + Number(header[4]) : null,
        lines: [],
      });
    else if (line.trim() && scenes.length) scenes.at(-1).lines.push(line.trim());
  }
  return scenes.map(({ lines, ...scene }) => {
    const text = lines.join(" ").replace(/\s+/g, " ").trim();
    const parts = text.split(/\(\((.+?)\)\)/).map((p) => p.trim());
    return { ...scene, script: joinWords(parts) };
  });
}

function findClips(video, scenes) {
  const dir = join(video, CLIPS);
  const run = existsSync(join(dir, "run.json")) ? readJson(join(dir, "run.json")) : null;
  const files = existsSync(dir) ? readdirSync(dir) : [];
  return scenes.map((scene) => {
    const entry = run?.scenes?.find((e) => e.scene === scene.n);
    const name =
      entry?.file ??
      files.find((f) => new RegExp(`^scene-${pad2(scene.n)}\\.(mp3|wav|m4a|flac|opus)$`).test(f));
    if (!name || !existsSync(join(dir, name)))
      fail(
        `scene ${scene.n} has no clip in ${shown(dir)}/. Run _shared/voiceover/generate.mjs first.`,
      );
    const alignment = join(dir, entry?.alignment ?? `scene-${pad2(scene.n)}.alignment.json`);
    return { file: join(dir, name), alignment: existsSync(alignment) ? alignment : null };
  });
}

function probeDuration(file) {
  return Number(
    execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=nw=1:nk=1",
      file,
    ])
      .toString()
      .trim(),
  );
}

// Speech runs from the end of the clip's leading silence to the start of its trailing one.
function speechBounds(file) {
  const duration = probeDuration(file);
  const log = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-af",
      `silencedetect=noise=${TRIM.silenceDb}dB:d=0.02`,
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  ).stderr;
  const silences = [];
  for (const line of log.split("\n")) {
    const s = line.match(/silence_start: ([\d.]+)/);
    const e = line.match(/silence_end: ([\d.]+)/);
    if (s) silences.push({ s: Number(s[1]), e: duration });
    if (e && silences.length) silences.at(-1).e = Number(e[1]);
  }
  let start = 0;
  let end = duration;
  if (silences.length && silences[0].s < 0.005) start = silences[0].e;
  const last = silences.at(-1);
  if (last && duration - last.e < 0.005 && last.e - last.s >= TRIM.minSilence) end = last.s;
  return { duration, start, end };
}

// ---------- words ----------

const norm = (w) =>
  w
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]/g, "");

// The spoken words of an alignment, in clip seconds, with [audio tags] left out.
function alignmentWords(file) {
  const a = readJson(file).alignment;
  if (!a?.characters?.length) return [];
  const words = [];
  let current = null;
  let tag = false;
  a.characters.forEach((ch, i) => {
    if (ch === "[") tag = true;
    if (tag || /\s/.test(ch)) {
      if (current) words.push(current);
      current = null;
      if (ch === "]") tag = false;
      return;
    }
    if (!current)
      current = {
        w: "",
        s: a.character_start_times_seconds[i],
        e: a.character_end_times_seconds[i],
      };
    current.w += ch;
    current.e = a.character_end_times_seconds[i];
  });
  if (current) words.push(current);
  return words;
}

// The script's words with times from the voice's words: matched parts by longest common subsequence,
// and unmatched words (a respelling, a misheard word) spread over the gap between their neighbors.
function scriptTimes(script, heard) {
  const words = script.split(" ").filter(Boolean);
  const parts = words
    .flatMap((w, wi) => w.split(/[-–—/]+/).map((p) => ({ n: norm(p), wi })))
    .filter((p) => p.n);
  const got = heard
    .flatMap((h) => h.w.split(/[-–—/]+/).map((p) => ({ n: norm(p), s: h.s, e: h.e })))
    .filter((p) => p.n);
  const L = Array.from({ length: parts.length + 1 }, () => new Int32Array(got.length + 1));
  for (let i = parts.length - 1; i >= 0; i--)
    for (let j = got.length - 1; j >= 0; j--)
      L[i][j] = parts[i].n === got[j].n ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const times = words.map(() => null);
  for (let i = 0, j = 0; i < parts.length && j < got.length;) {
    if (parts[i].n === got[j].n) {
      const t = (times[parts[i].wi] ??= { s: got[j].s, e: got[j].e });
      t.e = Math.max(t.e, got[j].e);
      i++;
      j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  }
  const first = heard[0]?.s ?? 0;
  const last = heard.at(-1)?.e ?? first;
  for (let i = 0; i < times.length; i++) {
    if (times[i]) continue;
    let j = i;
    while (j < times.length && !times[j]) j++;
    const a = i > 0 ? times[i - 1].e : first;
    const b = j < times.length ? times[j].s : last;
    for (let k = i; k < j; k++)
      times[k] = { s: a + ((k - i) / (j - i)) * (b - a), e: a + ((k - i + 1) / (j - i)) * (b - a) };
  }
  return words.map((w, i) => ({ w, s: times[i].s, e: times[i].e }));
}

// ---------- the cuts ----------

// Each segment's place in the footage, from the footage builder's own layout.
function placed(segments, baseOf = (s) => s.id) {
  const tl = layout(segments);
  return segments.map((s, i) => {
    const speed = s.dur ? (s.out - s.in) / s.dur : (s.speed ?? 1);
    const t = tl.segments[i];
    return {
      id: s.id,
      base: baseOf(s),
      take: s.take,
      in: s.in,
      out: s.out,
      speed,
      move: (s.out - s.in) / speed,
      hold: s.hold ?? 0,
      fade: s.fade ?? 0,
      start: t.start,
      end: t.end,
      note: s.note,
    };
  });
}

function readIndex(file) {
  const html = existsSync(file) ? readFileSync(file, "utf8") : "";
  const pick = (re) => {
    const m = html.match(re);
    return m ? Number(m[1]) : null;
  };
  return {
    html,
    root: pick(/id="root"[\s\S]*?data-duration="([\d.]+)"/),
    footage: pick(/id="footage"[\s\S]*?data-duration="([\d.]+)"/),
    endcard: pick(/id="endcard"[\s\S]*?data-start="([\d.]+)"/),
  };
}

// The new segments, from edit/'s and the fit list's spans.
function fitSegments(oldSegments, fit) {
  const edits = new Map();
  const where = new Map();
  for (const scene of fit.scenes) {
    for (const [id, value] of notes(scene.segments)) {
      if (!oldSegments.some((s) => s.id === id))
        fail(
          `scene ${scene.scene} edits segment "${id}", which isn't in edit/scripts/edit-list.json.`,
        );
      if (edits.has(id))
        fail(
          `segment "${id}" is edited in scenes ${where.get(id)} and ${scene.scene}; edit it once.`,
        );
      edits.set(id, value);
      where.set(id, scene.scene);
    }
  }
  const out = [];
  for (const s of oldSegments) {
    const spans = edits.get(s.id);
    if (spans === undefined || spans === "keep") {
      out.push({ ...s, _base: s.id });
      continue;
    }
    if (spans === "drop") continue;
    if (!Array.isArray(spans) || !spans.length)
      fail(`segment "${s.id}": give a list of spans, "keep", or "drop".`);
    let previous = null;
    spans.forEach((span, i) => {
      const name = `segment "${s.id}", span ${i + 1}`;
      if (!span || typeof span !== "object" || Array.isArray(span))
        fail(`${name}: each span is an object, such as { "to": 4.4, "hold": 1.5 }.`);
      for (const key of Object.keys(span))
        if (
          !key.startsWith("_") &&
          !["from", "to", "speed", "dur", "hold", "fade", "note"].includes(key)
        )
          fail(`${name}: unknown key "${key}".`);
      const from = span.from ?? (i === 0 ? s.in : previous);
      const to =
        span.to ??
        (i === spans.length - 1
          ? s.out
          : fail(`${name} needs a "to": only the last span ends at the segment's out by default.`));
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
        fail(`${name}: from ${from} and to ${to} are take seconds, with to after from.`);
      if (previous !== null && from < previous - 1e-9)
        fail(`${name} starts at ${from}, before the span before ends (${previous}).`);
      if (span.speed !== undefined && span.dur !== undefined)
        fail(`${name}: give speed or dur, not both.`);
      for (const key of ["speed", "dur"])
        if (span[key] !== undefined && !(Number.isFinite(span[key]) && span[key] > 0))
          fail(`${name}: ${key} must be a number above 0.`);
      for (const key of ["hold", "fade"])
        if (span[key] !== undefined && !(Number.isFinite(span[key]) && span[key] >= 0))
          fail(`${name}: ${key} must be seconds.`);
      const seg = {
        id: spans.length === 1 ? s.id : `${s.id}.${i + 1}`,
        take: s.take,
        in: from,
        out: to,
      };
      if (span.speed !== undefined && span.speed !== 1) seg.speed = span.speed;
      if (span.dur !== undefined) seg.dur = span.dur;
      if (span.hold) seg.hold = span.hold;
      const fade = span.fade ?? (i === 0 ? s.fade : undefined);
      if (fade) seg.fade = fade;
      const note = span.note ?? (i === 0 ? s.note : undefined);
      if (note) seg.note = note;
      out.push({ ...seg, _base: s.id });
      previous = to;
    });
  }
  if (!out.length) fail("the fit list drops every segment.");
  if (out[0].fade)
    fail(`the first segment, "${out[0].id}", can't crossfade in: nothing comes before it.`);
  const ids = new Set();
  for (const s of out) {
    if (ids.has(s.id))
      fail(`two new segments are named "${s.id}". Rename the old segment that ends in .N.`);
    ids.add(s.id);
  }
  return out;
}

// ---------- the time map ----------

function makeMap(ctx) {
  const byId = (segs, id) => segs.find((s) => s.id === id);
  const timeOfTake = (s, tau) => s.start + (tau - s.in) / s.speed;

  function oldSegAt(t) {
    const c = ctx.old.filter((s) => t >= s.start - 1e-9 && t <= s.end + 1e-9);
    if (!c.length) return t < 0 ? ctx.old[0] : ctx.old.at(-1);
    if (c.length === 1) return c[0];
    const [a, b] = c.slice(-2);
    return t >= b.start + b.fade / 2 ? b : a;
  }
  function toTake(s, t) {
    const rel = Math.max(0, t - s.start);
    if (rel <= s.move + 1e-9) return { tau: s.in + rel * s.speed };
    return { tau: s.out, holdRel: Math.min(rel - s.move, s.hold), holdLen: s.hold };
  }
  function fromTake(base, pos) {
    const cands = ctx.new.filter((s) => s.base === base);
    if (!cands.length) return null;
    if (pos.holdRel !== undefined) {
      const h = cands.find((s) => Math.abs(s.out - pos.tau) < 1e-6);
      if (h) {
        const hs = h.start + h.move;
        const he = hs + h.hold;
        const { holdRel: r, holdLen: L } = pos;
        if (h.hold <= 0) return hs;
        if (L - r <= 1.0) return Math.max(hs, he - (L - r));
        if (r <= 1.0) return Math.min(he, hs + r);
        return hs + (r / L) * h.hold;
      }
    }
    const tau = pos.tau;
    const inside = cands.find((s) => tau >= s.in - 1e-6 && tau <= s.out + 1e-6);
    if (inside) return timeOfTake(inside, tau);
    const before = cands.filter((s) => s.out < tau).at(-1);
    const after = cands.find((s) => s.in > tau);
    if (before && after) return after.start + after.fade / 2;
    if (after) return after.start;
    return before.end;
  }
  // A time in a dropped segment goes to where the next kept segment starts.
  function dropped(seg) {
    const i = ctx.old.indexOf(seg);
    for (const next of ctx.old.slice(i + 1)) {
      const first = ctx.new.find((s) => s.base === next.id);
      if (first) return first.start + first.fade / 2;
    }
    return ctx.newEndcard;
  }
  function mapOld(t, seg) {
    if (t >= ctx.oldDuration - 1e-9 && t >= ctx.oldEndcard)
      return ctx.newEndcard + (t - ctx.oldEndcard);
    const s = seg ?? oldSegAt(t);
    return fromTake(s.id, toTake(s, t)) ?? dropped(s);
  }
  // A scene's start on the old cut (which) or the new one.
  function sceneStart(spec, which) {
    const segs = which === "old" ? ctx.old : ctx.new;
    if (spec && typeof spec === "object" && spec.endcard !== undefined)
      return (which === "old" ? ctx.oldEndcard : ctx.newEndcard) + spec.endcard;
    const id = typeof spec === "string" ? spec : spec?.seg;
    if (typeof id !== "string")
      fail(
        `a scene's start is "<segment id>", { "seg": "<id>", "take": <seconds> }, or { "endcard": <seconds> }, not ${JSON.stringify(spec)}.`,
      );
    const exact = byId(segs, id);
    const base = exact?.base ?? (which === "old" ? id.replace(/\.\d+$/, "") : id);
    if (typeof spec === "object" && spec.take !== undefined) {
      if (exact) return timeOfTake(exact, spec.take);
      if (which === "old") {
        const s = byId(ctx.old, base);
        return s ? timeOfTake(s, spec.take) : null;
      }
      const t = fromTake(base, { tau: spec.take });
      if (t === null)
        fail(`scene start ${JSON.stringify(spec)}: no new segment comes from "${base}".`);
      return t;
    }
    const first = exact ?? segs.find((s) => s.base === base);
    if (!first) {
      if (which === "old") return null;
      fail(`scene start "${id}": no new segment comes from it.`);
    }
    return first.start + first.fade / 2;
  }
  return { oldSegAt, mapOld, mapTake: (base, tau) => fromTake(base, { tau }), sceneStart, byId };
}

// ---------- loading ----------

function load(video, options) {
  const near = (base) => relative(base, video);
  const name =
    [near(WORKSPACE), near(process.cwd())].find(
      (r) => r && !r.startsWith("..") && !isAbsolute(r),
    ) ?? video;
  const ctx = { video, name, edit: join(video, "edit"), out: join(video, OUT) };
  ctx.scenes = readTalkTrack(join(video, "plan/voiceover.md"));
  if (!ctx.scenes.length) fail("the talk track has no scenes.");
  const editList = join(ctx.edit, "scripts/edit-list.json");
  if (!existsSync(editList))
    fail(`${shown(editList)} doesn't exist. The fit starts from the approved no-voiceover edit.`);
  ctx.editList = readJson(editList);
  readEditList(editList);
  ctx.old = placed(ctx.editList.segments);
  ctx.oldDuration = r3(ctx.old.at(-1).end);
  ctx.index = readIndex(join(ctx.edit, "index.html"));
  ctx.oldEndcard = ctx.index.endcard ?? r3(ctx.oldDuration - 0.5);
  ctx.oldRoot = ctx.index.root ?? r3(ctx.oldEndcard + 7);
  ctx.endcardBefore = r3((ctx.index.footage ?? ctx.oldDuration) - ctx.oldEndcard);
  ctx.endcardLength = r3(ctx.oldRoot - ctx.oldEndcard);
  if (ctx.index.endcard === null || ctx.index.root === null)
    ctx.indexNote = `edit/index.html has no end card start or root length I can read, so the end card starts 0.5 s before the footage ends and lasts 7 s.`;
  const cues = join(ctx.edit, "overlays.json");
  const html = join(ctx.edit, "compositions/overlays.html");
  ctx.overlays = existsSync(cues)
    ? { kind: "cues", file: cues, data: readJson(cues) }
    : existsSync(html)
      ? { kind: "html", file: html, html: readFileSync(html, "utf8") }
      : null;
  ctx.clips = findClips(video, ctx.scenes);
  ctx.bounds = ctx.clips.map((c) => speechBounds(c.file));
  ctx.fitFile = join(video, FIT_LIST);
  ctx.fit = existsSync(ctx.fitFile) ? readJson(ctx.fitFile, "the fit list ") : null;
  if (ctx.fit) checkFit(ctx);
  ctx.words = loadWords(ctx);
  ctx.options = options;
  return ctx;
}

function checkFit(ctx) {
  const fit = ctx.fit;
  if (!Array.isArray(fit.scenes))
    fail(`${shown(ctx.fitFile)} needs a scenes list, one entry per talk-track scene.`);
  const want = ctx.scenes.map((s) => s.n);
  const got = fit.scenes.map((s) => s.scene);
  if (want.join(",") !== got.join(","))
    fail(
      `${shown(ctx.fitFile)} lists scenes ${got.join(", ")}; the talk track has ${want.join(", ")}. Give each scene an entry, in order.`,
    );
  for (const s of fit.scenes)
    if (s.start === undefined) fail(`scene ${s.scene} in the fit list has no start.`);
  ctx.lead = (s) => s.lead ?? fit.lead ?? DEFAULT_LEAD;
  ctx.tail = (s) => s.tail ?? fit.tail ?? DEFAULT_TAIL;
}

function loadWords(ctx) {
  const transcript = ctx.fit?.words
    ? readJson(resolve(dirname(ctx.fitFile), ctx.fit.words), "the fit list's words file ")
    : null;
  return ctx.scenes.map((scene, i) => {
    let heard = null;
    let from = null;
    if (transcript?.[String(scene.n)]) {
      heard = transcript[String(scene.n)].map((w) => ({ w: String(w.w), s: w.s, e: w.e }));
      from = "transcript";
    } else if (ctx.clips[i].alignment) {
      heard = alignmentWords(ctx.clips[i].alignment);
      from = "alignment";
    }
    if (!heard?.length) return { heard: [], script: [], from: null };
    return { heard, script: scriptTimes(scene.script, heard), from };
  });
}

// ---------- the fit ----------

function fitCut(ctx) {
  const segments = fitSegments(ctx.editList.segments, ctx.fit);
  ctx.newSegments = segments.map(({ _base, ...s }) => s);
  const bases = new Map(segments.map((s) => [s.id, s._base]));
  ctx.new = placed(ctx.newSegments, (s) => bases.get(s.id));
  ctx.newDuration = r3(ctx.new.at(-1).end);
  ctx.newEndcard = r3(ctx.newDuration - ctx.endcardBefore);
  ctx.newRoot = r3(ctx.newEndcard + ctx.endcardLength);
  ctx.map = makeMap(ctx);
  ctx.voices = placeVoices(ctx);
}

function placeVoices(ctx) {
  const voices = ctx.fit.scenes.map((entry, i) => {
    const b = ctx.bounds[i];
    const clipIn = Math.max(0, b.start - TRIM.pad);
    const clipOut = Math.min(b.duration, b.end + TRIM.pad);
    const start = ctx.map.sceneStart(entry.start, "new");
    const lead = ctx.lead(entry);
    const speechAt = start + lead;
    const at = speechAt - (b.start - clipIn);
    const w = ctx.words[i];
    const place = (x) => speechAt + Math.max(0, x - b.start);
    return {
      n: entry.scene,
      entry,
      bounds: b,
      clipIn,
      clipOut,
      start,
      lead,
      speechAt,
      speech: b.end - b.start,
      speechEnd: speechAt + (b.end - b.start),
      at,
      heard: w.heard.map((x) => ({ ...x, s: place(x.s), e: place(x.e) })),
      words: w.script.map((x) => ({ ...x, s: place(x.s), e: place(x.e) })),
      wordsFrom: w.from,
    };
  });
  // The tail runs from the end of the speech, and again from the last word where word times exist: a clip
  // can end in a breath the silence finder counts, and a transcript can end a word early.
  voices.forEach((v, i) => {
    v.end = voices[i + 1]?.start ?? ctx.newRoot;
    v.tail = v.end - v.speechEnd;
    v.tailWords = v.words.length ? v.end - v.words.at(-1).e : v.tail;
  });
  return voices;
}

function findWords(voice, phrase) {
  const want = String(phrase).split(/\s+/).map(norm);
  for (const list of [voice.heard, voice.words]) {
    const got = list.map((w) => norm(w.w));
    for (let i = 0; i + want.length <= got.length; i++) {
      if (want.every((w, k) => got[i + k] === w))
        return { s: list[i].s, e: list[i + want.length - 1].e };
    }
  }
  return null;
}

function resolvePin(ctx, pin, sceneN, what) {
  const off = pin.offset ?? 0;
  if (pin.words !== undefined) {
    const n = pin.scene ?? sceneN;
    const v = ctx.voices.find((x) => x.n === n);
    if (!v) fail(`${what}: scene ${n} isn't in the talk track.`);
    if (!v.words.length)
      fail(
        `${what}: scene ${n}'s clip has no word times. Generate it with generate.mjs, which saves its alignment, or name a transcript in the fit list's words.`,
      );
    const w = findWords(v, pin.words);
    if (!w)
      fail(
        `${what}: can't find "${pin.words}" in scene ${n}'s words: ${v.words.map((x) => x.w).join(" ")}`,
      );
    return (pin.edge === "end" ? w.e : w.s) + off;
  }
  if (pin.seg !== undefined) {
    const s = ctx.map.byId(ctx.new, pin.seg);
    if (!s)
      fail(
        `${what}: no new segment "${pin.seg}". New segments: ${ctx.new.map((x) => x.id).join(", ")}.`,
      );
    return (pin.edge === "end" ? s.end : s.start) + off;
  }
  fail(
    `${what}: a pin is { "words": "...", "offset": ... } or { "seg": "<new segment id>", "edge": "start", "offset": ... }, not ${JSON.stringify(pin)}.`,
  );
}

function pins(ctx) {
  const out = new Map();
  for (const entry of ctx.fit.scenes) {
    for (const [id, rule] of notes(entry.cues)) {
      if (out.has(id)) fail(`cue "${id}" is pinned in two scenes; pin it once.`);
      out.set(id, { rule: rule === "drop" ? { drop: true } : rule, scene: entry.scene });
    }
  }
  return out;
}

// The overlay clips of a hand-written layer: each element with an id, data-start, and data-duration.
function htmlClips(html) {
  const clips = [];
  for (const m of html.matchAll(/<(\w+)\b([^>]*)>/g)) {
    const attr = (name) => m[2].match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
    const id = attr("id");
    const start = attr("data-start");
    const dur = attr("data-duration");
    if (!id || start === undefined || dur === undefined || attr("data-composition-id")) continue;
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 400);
    const text = after
      .split(/<\/div>/)[0]
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const cls = attr("class") ?? "";
    const kind = /\bbadge\b|\bspeed\b/.test(cls + after.slice(0, 120))
      ? "badge"
      : /\bmarker\b/.test(cls)
        ? "mark"
        : /\bapp-chip\b/.test(cls)
          ? "chip"
          : /\bcallout\b/.test(cls)
            ? "callout"
            : "pill";
    clips.push({
      id,
      kind,
      start: Number(start),
      end: Number(start) + Number(dur),
      text,
      child: after.match(/^\s*<div id="([^"]+)"/)?.[1],
    });
  }
  return clips;
}

// Every overlay's new window: through the time map, then its pins.
function retimeOverlays(ctx) {
  if (!ctx.overlays) return { cues: [], dropped: [], unused: [] };
  const rules = pins(ctx);
  const used = new Set();
  // A cue that closed before the old end card closes before the new one: overlays.py keeps a cue's clip
  // 0.4 s past its end. One that ran into the end card keeps its time on it.
  const closes = ctx.overlays.kind === "cues" ? 0.45 : 0.05;
  const limit = (c) =>
    c.end > ctx.oldEndcard ? ctx.newEndcard + (c.end - ctx.oldEndcard) : ctx.newEndcard - closes;
  const list =
    ctx.overlays.kind === "cues"
      ? ctx.overlays.data.sections.flatMap((section, si) =>
          (section.cues ?? []).map((c) => ({
            ...c,
            section: si,
            text: c.text ?? (c.kind === "badge" ? "Sped up" : ""),
          })),
        )
      : htmlClips(ctx.overlays.html);
  const cues = [];
  const dropped = [];
  for (const c of list) {
    const key = rules.has(c.id) ? c.id : c.child && rules.has(c.child) ? c.child : null;
    const pin = key ? rules.get(key) : null;
    if (key) used.add(key);
    if (pin?.rule.drop) {
      dropped.push(c.id);
      continue;
    }
    const seg = ctx.map.oldSegAt(c.start);
    let start = ctx.map.mapOld(c.start, seg);
    let end = ctx.map.mapOld(c.end, c.end <= seg.end + 1e-6 ? seg : undefined);
    const what = `cue "${c.id}"`;
    if (pin?.rule.start) start = resolvePin(ctx, pin.rule.start, pin.scene, `${what}'s start`);
    if (pin?.rule.end) end = resolvePin(ctx, pin.rule.end, pin.scene, `${what}'s end`);
    end = Math.min(end, limit(c));
    cues.push({ ...c, oldStart: c.start, oldEnd: c.end, start, end, pinned: !!pin });
  }
  const unused = [...rules.keys()].filter((k) => !used.has(k));
  return { cues, dropped, unused };
}

// ---------- checks ----------

function checks(ctx, overlays) {
  const flags = [];
  const tight = 0.25;
  ctx.voices.forEach((v, i) => {
    const next = ctx.voices[i + 1];
    const tail = ctx.tail(v.entry);
    if (next && v.at + (v.clipOut - v.clipIn) > next.at + 1e-6)
      flags.push(
        `scene ${v.n}'s clip runs into scene ${next.n}'s by ${r2(v.at + v.clipOut - v.clipIn - next.at)} s: give scene ${v.n} more picture.`,
      );
    else if (Math.max(v.tail, v.tailWords) < tight)
      flags.push(
        `scene ${v.n}: ${r2(Math.max(v.tail, v.tailWords))} s from its last word to the next ${next ? "scene" : "cut's end"}, under ${tight} s.`,
      );
    else if (next && Math.min(v.tail, v.tailWords) > tail + 0.5)
      flags.push(
        `scene ${v.n}: ${r2(Math.min(v.tail, v.tailWords))} s of silence before scene ${next.n}, over its ${tail} s tail by ${r2(Math.min(v.tail, v.tailWords) - tail)} s.`,
      );
  });
  if (ctx.voices.at(-1).speechEnd > ctx.newRoot)
    flags.push(`the last scene's voice ends after the cut does (${clock(ctx.newRoot)}).`);
  // Footage the old cut never showed, which no blur was checked against.
  for (const s of ctx.new) {
    const shownRanges = ctx.old.filter((o) => o.take === s.take).map((o) => [o.in, o.out]);
    const extra = [];
    let from = s.in;
    for (const [a, b] of shownRanges.sort((x, y) => x[0] - y[0])) {
      if (b <= from) continue;
      if (a > from + 1e-6) extra.push([from, Math.min(a, s.out)]);
      from = Math.max(from, b);
      if (from >= s.out) break;
    }
    if (from < s.out - 1e-6) extra.push([from, s.out]);
    for (const [a, b] of extra.filter(([a, b]) => b - a > 0.02))
      flags.push(
        `${s.id} plays take ${s.take} ${r2(a)}–${r2(b)} s, which edit/ never showed: check those frames for privacy.`,
      );
  }
  // Every stretch faster than 1x needs a "Sped up" badge.
  const badges = overlays.cues.filter((c) => c.kind === "badge");
  for (const s of ctx.new) {
    if (s.speed <= 1.001 || s.move < 0.05) continue;
    const a = s.start;
    const b = s.start + s.move;
    if (!badges.some((c) => Math.min(c.end, b) - Math.max(c.start, a) > Math.min(0.3, (b - a) / 2)))
      flags.push(
        `${s.id} plays at ${r2(s.speed)}x (${clock(a)}–${clock(b)}) with no "Sped up" badge over it.`,
      );
  }
  for (const c of overlays.cues) {
    if (c.end - c.start < 0.3)
      flags.push(
        `cue ${c.id} is on screen ${r2(c.end - c.start)} s: its footage was cut. Drop it or pin it.`,
      );
    else if (c.kind !== "mark" && c.end - c.start < 1.2)
      flags.push(`cue ${c.id} is on screen only ${r2(c.end - c.start)} s.`);
  }
  for (const id of overlays.unused)
    flags.push(`the fit list pins cue "${id}", which isn't in edit/'s overlays.`);
  for (const s of ctx.new) {
    const prev = ctx.new[ctx.new.indexOf(s) - 1];
    if (s.fade && prev && (s.fade >= s.end - s.start || s.fade >= prev.end - prev.start))
      flags.push(
        `${s.id}'s ${s.fade} s crossfade is longer than it or the segment before it; the footage builder will fail.`,
      );
  }
  return flags;
}

// ---------- reports ----------

// The segments that play in [a, b): each segment counts from the middle of its crossfade in to the middle
// of the next one's.
function within(segs, a, b) {
  return segs.filter((s, i) => {
    const from = s.start + s.fade / 2;
    const next = segs[i + 1];
    const to = next ? next.start + next.fade / 2 : s.end;
    return Math.min(to, b) - Math.max(from, a) > 0.1;
  });
}

function kindOf(s, badges) {
  const parts = [];
  const badged = badges.some(
    (c) => Math.min(c.end, s.start + s.move) - Math.max(c.start, s.start) > 0.3,
  );
  if (s.speed > 1.001)
    parts.push(`sped ${r2(s.speed)}x, ${r2(s.move)} s${badged ? "" : ", no badge"}`);
  else if (s.speed < 0.999) parts.push(`slowed to ${r2(s.speed)}x, ${r2(s.move)} s`);
  else parts.push(`${badged ? "wait under a Sped up badge" : "action"}, ${r2(s.move)} s`);
  if (s.hold) parts.push(`then a ${r2(s.hold)} s hold`);
  return parts.join(", ");
}

function oldBadges(ctx) {
  if (!ctx.overlays) return [];
  if (ctx.overlays.kind === "cues")
    return ctx.overlays.data.sections
      .flatMap((s) => s.cues ?? [])
      .filter((c) => c.kind === "badge");
  return htmlClips(ctx.overlays.html).filter((c) => c.kind === "badge");
}

// The old cut's scene starts: the talk track's times, snapped to a segment's start or crossfade middle
// within a second.
function oldScenes(ctx) {
  const anchors = ctx.old
    .map((s) => ({ t: s.start + s.fade / 2, spec: s.id }))
    .concat({ t: ctx.oldEndcard + ENDCARD_LEAD, spec: { endcard: ENDCARD_LEAD } });
  const starts = ctx.scenes.map((scene, i) => {
    const fromFit = ctx.fit ? ctx.map?.sceneStart(ctx.fit.scenes[i].start, "old") : null;
    if (scene.talkStart === null)
      return { t: fromFit ?? (i === 0 ? 0 : null), spec: ctx.fit?.scenes[i].start ?? null };
    const near = anchors.reduce((best, a) =>
      Math.abs(a.t - scene.talkStart) < Math.abs(best.t - scene.talkStart) ? a : best,
    );
    if (Math.abs(near.t - scene.talkStart) <= 1.0) return near;
    const seg =
      ctx.old.find((s) => scene.talkStart >= s.start && scene.talkStart < s.end) ?? ctx.old.at(-1);
    return {
      t: scene.talkStart,
      spec: {
        seg: seg.id,
        take: r2(seg.in + Math.min(seg.move, scene.talkStart - seg.start) * seg.speed),
      },
    };
  });
  return starts.map((s, i) => ({ ...s, end: starts[i + 1]?.t ?? ctx.oldRoot }));
}

function stills(ctx, s) {
  const take = resolve(ctx.edit, "../record/recordings", ctx.editList.takes[s.take]);
  if (!existsSync(take)) return null;
  const log = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-ss",
      String(s.in),
      "-t",
      String(s.out - s.in),
      "-i",
      take,
      "-vf",
      "scale=960:-2,freezedetect=n=-60dB:d=0.4",
      "-an",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", maxBuffer: 1 << 26 },
  ).stderr;
  const out = [];
  for (const line of log.split("\n")) {
    const a = line.match(/freeze_start: ([\d.]+)/);
    const b = line.match(/freeze_end: ([\d.]+)/);
    if (a) out.push([s.in + Number(a[1]), s.out]);
    if (b && out.length) out.at(-1)[1] = s.in + Number(b[1]);
  }
  return out;
}

function report(ctx) {
  const scenes = oldScenes(ctx);
  const badges = oldBadges(ctx);
  console.log(
    `${ctx.name}: edit/ runs ${clock(ctx.oldRoot)} (footage ${ctx.oldDuration} s, end card at ${ctx.oldEndcard}).`,
  );
  if (ctx.indexNote) console.log(`Note: ${ctx.indexNote}`);
  const lead = ctx.fit?.lead ?? DEFAULT_LEAD;
  const tail = ctx.fit?.tail ?? DEFAULT_TAIL;
  let total = 0;
  ctx.scenes.forEach((scene, i) => {
    const old = scenes[i];
    const b = ctx.bounds[i];
    const speech = b.end - b.start;
    const l = ctx.fit ? ctx.lead(ctx.fit.scenes[i]) : lead;
    const t = ctx.fit ? ctx.tail(ctx.fit.scenes[i]) : tail;
    const slot = old.t === null ? null : old.end - old.t;
    const last = i === ctx.scenes.length - 1;
    const need = l + speech + (last ? 0 : t);
    const diff = slot === null ? null : need - slot;
    if (diff !== null && !last) total += diff;
    console.log(
      `\n${pad2(scene.n)} ${scene.title}: edit/ ${old.t === null ? "?" : `${clock(old.t)}–${clock(old.end)}, ${r2(slot)} s`}. Voice ${r2(speech)} s (clip ${r2(b.duration)} s); with lead ${l} and tail ${last ? 0 : t}, it needs ${r2(need)} s${diff === null ? "" : last ? (diff > 0 ? `: the end card is ${r2(diff)} s short` : "") : Math.abs(diff) < 0.05 ? ": it fits" : diff > 0 ? `: add ${r2(diff)} s` : `: cut ${r2(-diff)} s`}.`,
    );
    if (old.t === null) return;
    for (const s of within(ctx.old, old.t, old.end)) {
      console.log(
        `   ${s.id.padEnd(16)} take ${s.take} ${r2(s.in)}–${r2(s.out)}, ${clock(s.start)}–${clock(s.end)}: ${kindOf(s, badges)}${s.fade ? `; ${s.fade} s crossfade in` : ""}`,
      );
      if (ctx.options.stills) {
        const list = stills(ctx, s);
        if (list === null)
          console.log(`      stills: take ${s.take}'s video isn't in record/recordings/.`);
        else if (list.length)
          console.log(
            `      stills (take seconds): ${list.map(([a, b]) => `${r2(a)}–${r2(b)}`).join(", ")}`,
          );
      }
    }
  });
  console.log(
    `\nIn all, the voice needs ${total >= 0 ? `${r2(total)} s more` : `${r2(-total)} s less`} picture than edit/ gives it, before the end card.`,
  );
  return scenes;
}

function preview(ctx, overlays, flags) {
  console.log(
    `\nWith ${shown(ctx.fitFile)}: footage ${ctx.newDuration} s, end card at ${ctx.newEndcard}, ${clock(ctx.newRoot)} in all (edit/ ${clock(ctx.oldRoot)}).`,
  );
  ctx.voices.forEach((v) => {
    const segs = within(ctx.new, v.start, v.end);
    console.log(
      `\n${pad2(v.n)} ${clock(v.start)}–${clock(v.end)}, ${r2(v.end - v.start)} s: voice ${clock(v.speechAt)}–${clock(v.speechEnd)}, tail ${r2(v.tail)} s${Math.abs(v.tailWords - v.tail) > 0.1 ? ` (${r2(v.tailWords)} s after the last word)` : ""}.${v.entry.fit ? ` ${v.entry.fit}` : ""}`,
    );
    for (const s of segs)
      console.log(
        `   ${s.id.padEnd(16)} take ${s.take} ${r2(s.in)}–${r2(s.out)}, ${clock(s.start)}–${clock(s.end)}: ${s.speed > 1.001 ? `${r2(s.speed)}x` : s.speed < 0.999 ? `${r2(s.speed)}x` : "1x"}, ${r2(s.move)} s${s.hold ? ` + ${r2(s.hold)} s hold` : ""}${s.fade ? `; ${s.fade} s crossfade in` : ""}`,
      );
  });
  if (overlays.cues.length) {
    console.log("\nCues on the new cut, and the words under each caption:");
    const all = ctx.voices.flatMap((v) => v.words);
    for (const c of [...overlays.cues].sort((a, b) => a.start - b.start)) {
      const said =
        c.kind === "pill" || c.kind === "callout"
          ? all
              .filter((w) => w.e > c.start - 0.8 && w.s < c.end + 0.24)
              .map((w) => w.w)
              .join(" ")
          : "";
      console.log(
        `   ${c.kind.padEnd(7)} ${c.id.padEnd(10)} ${clock(c.start)}–${clock(c.end)} ${r2(
          c.end - c.start,
        )
          .toFixed(1)
          .padStart(
            5,
          )} s${c.pinned ? " (pinned)" : ""}  ${String(c.text ?? "").slice(0, 50)}${said ? `\n              voice: ${said.slice(0, 120)}` : ""}`,
      );
    }
    if (overlays.dropped.length) console.log(`   dropped: ${overlays.dropped.join(", ")}`);
  }
  console.log(flags.length ? `\nFlags:\n${flags.map((f) => `   ${f}`).join("\n")}` : "\nNo flags.");
}

// ---------- writing ----------

function draft(ctx, scenes) {
  const badges = oldBadges(ctx);
  const body = {
    _readme: `The fit list for ${ctx.name}'s AI voiceover: how _shared/voiceover/fit.mjs apply re-times edit/ into edit-ai-vo/. fit.mjs plan wrote this draft, which changes nothing yet: give each scene the segment edits and cue pins its voice needs. The format is in fit.mjs's header.`,
    lead: DEFAULT_LEAD,
    tail: DEFAULT_TAIL,
    scenes: ctx.scenes.map((scene, i) => {
      const old = scenes[i];
      const b = ctx.bounds[i];
      const last = i === ctx.scenes.length - 1;
      const need = DEFAULT_LEAD + (b.end - b.start) + (last ? 0 : DEFAULT_TAIL);
      const slot = old.t === null ? null : old.end - old.t;
      const segs = old.t === null ? [] : within(ctx.old, old.t, old.end);
      return {
        scene: scene.n,
        _title: scene.title,
        _need:
          slot === null
            ? `the voice needs ${r2(need)} s`
            : `slot ${r2(slot)} s, the voice needs ${r2(need)} s: ${need > slot ? `add ${r2(need - slot)}` : `cut ${r2(slot - need)}`} s`,
        _segments: segs.map((s) => `${s.id}: ${kindOf(s, badges)}`),
        start: old.spec ?? (i === 0 ? ctx.old[0].id : null),
        fit: "",
        segments: {},
        cues: {},
      };
    }),
  };
  writeJson(ctx.fitFile, body);
}

function copyEdit(ctx) {
  const copied = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(ctx.edit, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (
        entry.name === ".DS_Store" ||
        entry.name === "node_modules" ||
        COPY_SKIP.some((p) => `${path}/`.startsWith(p))
      )
        continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && !existsSync(join(ctx.out, path))) {
        mkdirSync(dirname(join(ctx.out, path)), { recursive: true });
        copyFileSync(join(ctx.edit, path), join(ctx.out, path));
        copied.push(path);
      }
    }
  };
  walk("");
  if (!existsSync(join(ctx.out, ".gitignore"))) {
    writeText(join(ctx.out, ".gitignore"), GITIGNORE);
    copied.push(".gitignore");
  }
  return copied;
}

function retitle(text, ctx) {
  return text?.replace(/^(\d+):(\d\d) /, (m, mm, ss) => {
    const t = ctx.map.mapOld(Number(mm) * 60 + Number(ss));
    return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")} `;
  });
}

function writeOverlays(ctx, overlays) {
  if (ctx.overlays?.kind !== "cues") return null;
  const data = JSON.parse(JSON.stringify(ctx.overlays.data));
  const byId = new Map(overlays.cues.map((c) => [c.id, c]));
  const line =
    "Re-timed to the AI voiceover by _shared/voiceover/fit.mjs apply, from ../edit/overlays.json and scripts/fit-list.json. Change those and run apply again.";
  if (data._readme !== undefined)
    data._readme = `${line} ${typeof data._readme === "string" ? data._readme : ""}`.trim();
  data.header = [line, ...(data.header ?? [])];
  if (data.end !== undefined) data.end = r2(ctx.newEndcard + (data.end - ctx.oldEndcard));
  for (const section of data.sections) {
    if (section.title) section.title = retitle(section.title, ctx);
    if (typeof section.note === "string") section.note = retitle(section.note, ctx);
    section.cues = (section.cues ?? []).filter((c) => byId.has(c.id));
    for (const c of section.cues) {
      c.start = r2(byId.get(c.id).start);
      c.end = r2(byId.get(c.id).end);
    }
  }
  data.sections = data.sections.filter((s) => s.cues.length);
  const file = join(ctx.out, "overlays.json");
  writeJson(file, data);
  const html = join(ctx.out, "compositions/overlays.html");
  const r = spawnSync("python3", [OVERLAYS_PY, file, html], { encoding: "utf8" });
  if (r.status !== 0)
    fail(`the overlay generator failed: ${(r.stderr || r.error?.message || "").trim()}`);
  return [file, html];
}

function writeIndex(ctx) {
  let s = ctx.index.html;
  if (!s) return null;
  const f = (n) => num(n);
  s = s.replace(/(id="root"[\s\S]*?data-duration=")[\d.]+"/, `$1${f(ctx.newRoot)}"`);
  s = s.replace(/(id="footage"[\s\S]*?data-duration=")[\d.]+"/, `$1${f(ctx.newDuration)}"`);
  s = s.replace(/(id="endcard"[\s\S]*?data-start=")[\d.]+"/, `$1${f(ctx.newEndcard)}"`);
  s = s.replace(/tl\.set\(\{\}, \{\}, [\d.]+\)/, `tl.set({}, {}, ${f(ctx.newRoot)})`);
  s = s.replace(/16:9, [\d.]+ seconds/, `16:9, ${f(ctx.newRoot)} seconds`);
  s = s.replace(
    /End card, [\d.]+ to [\d.]+ seconds/,
    `End card, ${f(ctx.newEndcard)} to ${f(ctx.newRoot)} seconds`,
  );
  s = s.replace(/footage ends at [\d.]+\./, `footage ends at ${f(ctx.newDuration)}.`);
  const file = join(ctx.out, "index.html");
  writeText(file, s);
  return file;
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}

function apply(ctx, overlays, flags) {
  mkdirSync(ctx.out, { recursive: true });
  const copied = copyEdit(ctx);
  const written = [];
  const editList = { ...ctx.editList };
  editList._readme =
    `Written by _shared/voiceover/fit.mjs apply from ../../edit/scripts/edit-list.json and fit-list.json, beside this file: edit/'s takes and blurs, with each segment re-timed to the AI voiceover. Change the fit list and run apply again, rather than editing this file. ${typeof ctx.editList._readme === "string" ? `edit/'s note: ${ctx.editList._readme}` : ""}`.trim();
  editList.segments = ctx.newSegments;
  const editListFile = join(ctx.out, "scripts/edit-list.json");
  writeJson(editListFile, editList);
  readEditList(editListFile);
  written.push(editListFile);
  const timeline = layout(ctx.newSegments);
  writeText(join(ctx.out, "timeline.json"), JSON.stringify(timeline, null, 2) + "\n");
  written.push(join(ctx.out, "timeline.json"));
  const files = writeOverlays(ctx, overlays);
  if (files) written.push(...files);
  const index = writeIndex(ctx);
  if (index) written.push(index);

  const scenes = oldScenes(ctx);
  const timeMap = {
    _readme:
      "Written by _shared/voiceover/fit.mjs apply. How the AI-voiceover cut (edit-ai-vo/) re-times edit/: each edit/ segment's new pieces, each scene's start on both cuts, and each overlay's old and new times, in seconds.",
    old: { footage: ctx.oldDuration, endcard: ctx.oldEndcard, duration: ctx.oldRoot },
    new: { footage: ctx.newDuration, endcard: ctx.newEndcard, duration: ctx.newRoot },
    segments: ctx.old.map((s) => ({
      id: s.id,
      take: s.take,
      start: r3(s.start),
      end: r3(s.end),
      pieces: ctx.new
        .filter((n) => n.base === s.id)
        .map((n) => ({
          id: n.id,
          takeIn: n.in,
          takeOut: n.out,
          start: r3(n.start),
          end: r3(n.end),
        })),
    })),
    scenes: ctx.voices.map((v, i) => ({
      scene: v.n,
      oldStart: scenes[i].t === null ? null : r3(scenes[i].t),
      newStart: r3(v.start),
    })),
    overlays: overlays.cues.map((c) => ({
      id: c.id,
      kind: c.kind,
      oldStart: c.oldStart,
      oldEnd: c.oldEnd,
      start: r2(c.start),
      end: r2(c.end),
      pinned: c.pinned || undefined,
    })),
    dropped: overlays.dropped,
  };
  writeJson(join(ctx.out, "time-map.json"), timeMap);
  written.push(join(ctx.out, "time-map.json"));

  const placement = {
    _readme:
      "Written by _shared/voiceover/fit.mjs apply; mix.mjs reads it. Each scene's clip, trimmed to clipIn–clipOut (its speech plus 80 ms), plays from at on the new cut, so its speech starts at speechStart, lead seconds after the scene starts. words are the script's words, with their times on the new cut.",
    video: ctx.name,
    duration: ctx.newRoot,
    footage: ctx.newDuration,
    endcard: ctx.newEndcard,
    trim: { silenceDb: TRIM.silenceDb, pad: TRIM.pad, fade: TRIM.fade },
    scenes: ctx.voices.map((v, i) => ({
      scene: v.n,
      title: ctx.scenes[i].title,
      clip: relative(ctx.video, ctx.clips[i].file),
      clipSha256: sha256(ctx.clips[i].file),
      clipDuration: r3(v.bounds.duration),
      start: r3(v.start),
      lead: v.lead,
      speechStart: r3(v.speechAt),
      speechEnd: r3(v.speechEnd),
      next: r3(v.end),
      tail: r3(v.tail),
      clipIn: v.clipIn,
      clipOut: v.clipOut,
      at: v.at,
      script: ctx.scenes[i].script,
      wordsFrom: v.wordsFrom,
      words: v.words.map((w) => [w.w, r3(w.s), r3(w.e)]),
    })),
  };
  writeJson(join(ctx.out, "voice-placement.json"), placement);
  written.push(join(ctx.out, "voice-placement.json"));

  console.log(
    `\nWrote ${ctx.name}/${OUT}/: footage ${ctx.newDuration} s, end card at ${ctx.newEndcard}, ${clock(ctx.newRoot)} in all (edit/ ${clock(ctx.oldRoot)}).`,
  );
  if (copied.length)
    console.log(`  Copied from edit/: ${copied.length} file${copied.length === 1 ? "" : "s"}.`);
  for (const file of written) console.log(`  ${shown(file)}`);
  if (ctx.overlays?.kind === "html") {
    console.log(
      `\n${shown(join(ctx.out, "compositions/overlays.html"))} is hand-written, so apply leaves it as it is. Move each clip's data-start and data-duration, and its GSAP times, to these (time-map.json has them too):`,
    );
    for (const c of overlays.cues)
      console.log(
        `   ${c.id.padEnd(10)} ${r2(c.oldStart)}–${r2(c.oldEnd)}  →  data-start="${num(Math.max(0, c.start))}" data-duration="${num(c.end - c.start)}"${c.pinned ? "  (pinned)" : ""}`,
      );
    if (overlays.dropped.length) console.log(`   drop: ${overlays.dropped.join(", ")}`);
  }
  if (flags.length) console.log(`\nFlags:\n${flags.map((f) => `   ${f}`).join("\n")}`);
  console.log(
    `\nNext: node ${ctx.name}/${OUT}/scripts/build-footage.mjs, then render edit-ai-vo/ to edit-ai-vo/renders/picture.mp4 and run _shared/voiceover/mix.mjs ${ctx.name}.`,
  );
}

// ---------- main ----------

const options = parseArgs(process.argv.slice(2));
const ctx = load(videoFolder(options.video), options);
if (ctx.fit) fitCut(ctx);

if (options.mode === "plan") {
  const scenes = report(ctx);
  if (!ctx.fit) {
    draft(ctx, scenes);
    console.log(
      `\nWrote a draft fit list, ${shown(ctx.fitFile)}: each scene's start, and no edits yet. Give each scene its edits, then run plan again to preview them.`,
    );
  } else {
    const overlays = retimeOverlays(ctx);
    preview(ctx, overlays, checks(ctx, overlays));
  }
} else {
  if (!ctx.fit)
    fail(`${shown(ctx.fitFile)} doesn't exist yet. Run fit.mjs plan ${options.video} for a draft.`);
  const overlays = retimeOverlays(ctx);
  apply(ctx, overlays, checks(ctx, overlays));
}
