#!/usr/bin/env node
// Mixes a video's AI voiceover onto its rendered picture: the voice track from the clips where fit.mjs
// placed them, its level, the export, and its subtitles.
//
// Usage, from the videos workspace:
//   node _shared/voiceover/mix.mjs <series>/<slug> [--picture <mp4>] [--out <mp4>] [--replace] [--no-check]
//
//   --picture   the rendered picture; default <video>/edit-ai-vo/renders/picture.mp4. Its video is copied.
//   --out       the export; default <video>/exports/<series>-<slug>-ai-vo.mp4, with its .srt beside it.
//               An existing export or SRT stops it, unless --replace.
//   --no-check  skips the word check.
//
// It reads <video>/edit-ai-vo/voice-placement.json, which fit.mjs apply writes, and stops when a clip has
// changed since then.
//   1. The voice track: each clip trimmed to its speech plus 80 ms, with 10 ms fades, placed so its speech
//      starts at its scene's start plus the lead, at 48 kHz. Never sped up, slowed, or compressed.
//   2. The level: one steady gain to voiceover.mix.lufs, plus a true-peak limiter at voiceover.mix.truePeak
//      where peaks pass it, measured in the final dual-mono layout. When the target would need more than
//      voiceover.mix.maxLimitDb of limiting on any peak, the level steps down 0.25 LU at a time until it
//      doesn't, and the report says so. Saved as <video>/edit-ai-vo/assets/audio/voiceover.wav.
//   3. The export: the picture's video, copied, and the voice as AAC 192 kbps, 48 kHz stereo, +faststart.
//   4. The subtitles: one cue per sentence, a long one split at a clause, with the script's words (no audio
//      tags, no respellings) at the voice's word times.
//   5. The word check: with uv on the PATH, faster-whisper small.en transcribes the export, and every
//      script word should be heard, in order. It reports differences and never fails.
//
// Config, in config.local.json, each optional:
//   voiceover.mix.lufs        integrated loudness to aim for; default -19
//   voiceover.mix.truePeak    the limiter's ceiling, in dBTP; default -2.0
//   voiceover.mix.maxLimitDb  the most the limiter may take off a peak, in dB; default 2.5
// Needs ffmpeg and ffprobe on the PATH.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_FILE, WORKSPACE, setting } from "../config.mjs";

const USAGE =
  "Usage: node _shared/voiceover/mix.mjs <series>/<slug> [--picture <mp4>] [--out <mp4>] [--replace] [--no-check]";
const RATE = 48000;
const DUAL = 10 * Math.log10(2);
const RESAMPLE = "filter_size=32:phase_shift=10:cutoff=0.97";
const DEFAULTS = { lufs: -19, truePeak: -2.0, maxLimitDb: 2.5 };
const STEP = 0.25;
const MAX_DROP = 6;
const CHECK_MODEL = "small.en";

const r2 = (n) => Math.round(n * 100) / 100;
const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, "0")}`;
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { maxBuffer: 1 << 30, ...opts });
const fail = (message) => {
  console.error(`mix: ${message}`);
  process.exit(1);
};
const shown = (path) => {
  const near = relative(process.cwd(), path) || ".";
  return near.startsWith("..") || isAbsolute(near) ? path : near;
};

// ---------- arguments and settings ----------

function parseArgs(argv) {
  const options = { replace: false, check: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => argv[++i] ?? fail(`${arg} needs a value.\n${USAGE}`);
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
    } else if (arg === "--picture") options.picture = resolve(value());
    else if (arg === "--out") options.out = resolve(value());
    else if (arg === "--replace") options.replace = true;
    else if (arg === "--no-check") options.check = false;
    else if (arg.startsWith("-")) fail(`unknown option ${arg}.\n${USAGE}`);
    else if (!options.video) options.video = arg;
    else fail(`unexpected argument ${arg}.\n${USAGE}`);
  }
  if (!options.video) fail(`name the video folder, such as quick-tips/install-the-cli.\n${USAGE}`);
  return options;
}

function videoFolder(name) {
  for (const base of [process.cwd(), WORKSPACE]) {
    const folder = resolve(base, name);
    if (existsSync(join(folder, "edit-ai-vo/voice-placement.json"))) return folder;
  }
  fail(
    `${name} has no edit-ai-vo/voice-placement.json. Run _shared/voiceover/fit.mjs apply ${name} first.`,
  );
}

function levels() {
  const out = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    let value = fallback;
    if (existsSync(CONFIG_FILE)) {
      try {
        value = setting(`voiceover.mix.${key}`, fallback);
      } catch (error) {
        fail(error.message);
      }
    }
    if (typeof value !== "number" || !Number.isFinite(value))
      fail(`voiceover.mix.${key} must be a number, such as ${fallback}.`);
    out[key] = value;
  }
  if (out.maxLimitDb < 0) fail("voiceover.mix.maxLimitDb can't be below 0.");
  return out;
}

// ---------- audio ----------

function probeDuration(file) {
  return Number(
    run("ffprobe", [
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

function decode(file, rate = RATE) {
  const buf = run("ffmpeg", [
    "-v",
    "error",
    "-i",
    file,
    "-ac",
    "1",
    "-af",
    `aresample=${rate}:${RESAMPLE}`,
    "-f",
    "f32le",
    "-",
  ]);
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
}

function ebur128(file) {
  const log = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"],
    { encoding: "utf8" },
  ).stderr;
  const tail = log.slice(log.lastIndexOf("Summary:"));
  const pick = (re) => Number(tail.match(re)?.[1]);
  return {
    I: pick(/I:\s+(-?[\d.]+) LUFS/),
    LRA: pick(/LRA:\s+(-?[\d.]+) LU/),
    TP: pick(/Peak:\s+(-?[\d.]+) dBFS/),
  };
}

// Peaks in 5 ms blocks of the 4x-oversampled track, in dB.
function blockPeaks(file) {
  const x = decode(file, RATE * 4);
  const block = RATE * 4 * 0.005;
  const peaks = [];
  for (let i = 0; i < x.length; i += block) {
    let m = 0;
    for (let k = i; k < Math.min(i + block, x.length); k++) m = Math.max(m, Math.abs(x[k]));
    peaks.push(m > 0 ? 20 * Math.log10(m) : -120);
  }
  return peaks;
}

// What a limiter at the ceiling would take off, after a steady gain: the most on any block, and how many
// separate peaks it touches.
function limitingFor(peaks, gainDb, ceiling) {
  let max = 0;
  let blocks = 0;
  let events = 0;
  let inside = false;
  for (const p of peaks) {
    const over = p + gainDb - ceiling;
    if (over > 0) {
      max = Math.max(max, over);
      blocks++;
      if (!inside) events++;
      inside = true;
    } else inside = false;
  }
  return { max, blocks, events };
}

function buildTrack(placement, video, file) {
  const total = Math.round(placement.duration * RATE);
  const track = new Float32Array(total);
  const fade = Math.round(placement.trim.fade * RATE);
  for (const s of placement.scenes) {
    const x = decode(join(video, s.clip));
    const clip = x.slice(
      Math.round(s.clipIn * RATE),
      Math.min(x.length, Math.round(s.clipOut * RATE)),
    );
    for (let k = 0; k < fade && k < clip.length; k++) {
      clip[k] *= k / fade;
      clip[clip.length - 1 - k] *= k / fade;
    }
    const at = Math.round(s.at * RATE);
    for (let k = 0; k < clip.length && at + k < total; k++)
      if (at + k >= 0) track[at + k] += clip[k];
    console.log(
      `  ${String(s.scene).padStart(2)} ${clock(s.at)}–${clock(s.at + clip.length / RATE)}: speech from ${clock(s.speechStart)}, ${r2(s.clipOut - s.clipIn)} s of ${r2(s.clipDuration)} s`,
    );
  }
  run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "f32le",
      "-ar",
      String(RATE),
      "-ac",
      "1",
      "-i",
      "-",
      "-c:a",
      "pcm_f32le",
      file,
    ],
    { input: Buffer.from(track.buffer) },
  );
}

function level(raw, out, target) {
  const m = ebur128(raw);
  if (!Number.isFinite(m.I)) fail("the voice track is silent.");
  const peaks = blockPeaks(raw);
  let pick = null;
  for (let t = target.lufs; t >= target.lufs - MAX_DROP - 1e-9; t -= STEP) {
    const option = {
      lufs: t,
      gain: t - DUAL - m.I,
      ...limitingFor(peaks, t - DUAL - m.I, target.truePeak),
    };
    pick = option;
    if (option.max <= target.maxLimitDb) break;
  }
  const chain = [`volume=${pick.gain.toFixed(3)}dB`];
  if (pick.max > 0)
    chain.push(
      `aresample=${RATE * 4}:${RESAMPLE}`,
      `alimiter=limit=${Math.pow(10, target.truePeak / 20).toFixed(4)}:attack=5:release=60:level=0:latency=1`,
      `aresample=${RATE}:${RESAMPLE}`,
    );
  chain.push("pan=stereo|c0=c0|c1=c0");
  mkdirSync(dirname(out), { recursive: true });
  run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    raw,
    "-af",
    chain.join(","),
    "-c:a",
    "pcm_s24le",
    "-ar",
    String(RATE),
    out,
  ]);
  return { raw: m, pick };
}

// ---------- subtitles ----------

function wrap(text, width = 42) {
  const lines = [];
  let line = "";
  for (const w of text.split(" ")) {
    if (line && `${line} ${w}`.length > width) {
      lines.push(line);
      line = w;
    } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(line);
  return lines;
}

// One line up to 42 characters, else two, split where their lengths are closest.
function balance(text, width = 42) {
  if (text.length <= width) return [text];
  const words = text.split(" ");
  let best = null;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const worst = Math.max(a.length, b.length);
    if (!best || worst < best.worst) best = { worst, lines: [a, b] };
  }
  return best.lines;
}

// Sentences, with any sentence longer than two subtitle lines split at its clause punctuation, else before
// the conjunction nearest its middle, else at its middle word.
function cuesOf(text) {
  const out = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const pieces = [sentence];
    for (let k = 0; k < pieces.length; k++) {
      if (wrap(pieces[k]).length <= 2) continue;
      const words = pieces[k].split(" ");
      const mid = pieces[k].length / 2;
      const nearest = (test) => {
        let best = null;
        let at = 0;
        words.forEach((w, i) => {
          at += w.length + 1;
          if (
            i < words.length - 1 &&
            test(w, words[i + 1]) &&
            (!best || Math.abs(at - mid) < Math.abs(best.at - mid))
          )
            best = { i, at };
        });
        return best;
      };
      const best = nearest((w) => /[,:;]$/.test(w)) ??
        nearest((w, next) => /^(and|but|so|instead|because)$/i.test(next)) ?? {
          i: Math.floor(words.length / 2) - 1,
        };
      pieces.splice(k, 1, words.slice(0, best.i + 1).join(" "), words.slice(best.i + 1).join(" "));
      k--;
    }
    out.push(...pieces);
  }
  return out;
}

const srtTime = (t) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

function subtitles(placement) {
  const cues = [];
  const estimated = [];
  for (const s of placement.scenes) {
    const words = s.script.split(" ").filter(Boolean);
    let times =
      s.words?.length === words.length ? s.words.map(([, a, b]) => ({ s: a, e: b })) : null;
    if (!times) {
      // No word times: spread the words over the speech.
      estimated.push(s.scene);
      const span = (s.speechEnd - s.speechStart) / words.length;
      times = words.map((_, i) => ({
        s: s.speechStart + i * span,
        e: s.speechStart + (i + 1) * span,
      }));
    }
    let i = 0;
    cuesOf(s.script).forEach((text, k) => {
      const n = text.split(" ").filter(Boolean).length;
      const first = times[i];
      const last = times[i + n - 1];
      cues.push({
        text,
        s: k === 0 ? Math.max(first.s, s.speechStart - 0.05) : first.s,
        e: last.e,
      });
      i += n;
    });
  }
  cues.forEach((c, i) => {
    const limit = cues[i + 1] ? cues[i + 1].s - 0.05 : placement.duration;
    c.e = Math.min(c.e + 0.3, limit);
    if (c.e - c.s < 1.0) c.e = Math.min(c.s + 1.0, limit);
  });
  const srt = cues
    .map((c, i) => `${i + 1}\n${srtTime(c.s)} --> ${srtTime(c.e)}\n${balance(c.text).join("\n")}\n`)
    .join("\n");
  return { srt, count: cues.length, estimated };
}

// ---------- word check ----------

const ONES =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const spell = (n) =>
  n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : "");

// Words to compare: lowercase, no punctuation, and numbers under 100 spelled out.
function tokens(text) {
  return String(text)
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .split(/[\s\-\u2013\u2014/]+/)
    .map((w) => w.replace(/[^a-z0-9']/g, "").replace(/^'+|'+$/g, ""))
    .filter(Boolean)
    .flatMap((w) => (/^\d{1,2}$/.test(w) ? spell(Number(w)).split(" ") : [w]));
}

// The script's words against the heard words. A difference that is only spacing, such as "GitHub"
// heard as "Git Hub", counts as a match.
function compare(script, heard) {
  const a = tokens(script);
  const b = tokens(heard);
  const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const differences = [];
  let matched = dp[0][0];
  let span = null;
  let i = 0;
  let j = 0;
  const close = () => {
    if (span && span.script.join("") === span.heard.join("")) matched += span.script.length;
    else if (span && span.script.length)
      differences.push({ script: span.script.join(" "), heard: span.heard.join(" ") });
    span = null;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      i++;
      j++;
      continue;
    }
    span ??= { script: [], heard: [] };
    if (j < b.length && (i === a.length || dp[i][j + 1] >= dp[i + 1][j])) span.heard.push(b[j++]);
    else span.script.push(a[i++]);
  }
  close();
  return { scriptWords: a.length, matched, differences };
}

const TRANSCRIBE = `
import json, sys
from faster_whisper import WhisperModel
model = WhisperModel(sys.argv[1], device="cpu", compute_type="int8")
segments, _ = model.transcribe(sys.argv[3], language="en", word_timestamps=True, beam_size=5, condition_on_previous_text=False)
json.dump([w.word.strip() for seg in segments for w in seg.words], open(sys.argv[2], "w"))
`;

function wordCheck(file, placement, scratch) {
  if (spawnSync("uv", ["--version"], { stdio: "ignore" }).status !== 0)
    return "Word check skipped: uv isn't on the PATH.";
  const wav = join(scratch, "final-16k.wav");
  const out = join(scratch, "words.json");
  run("ffmpeg", ["-v", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", wav]);
  const r = spawnSync(
    "uv",
    [
      "run",
      "--quiet",
      "--with",
      "faster-whisper",
      "python",
      "-c",
      TRANSCRIBE,
      CHECK_MODEL,
      out,
      wav,
    ],
    { encoding: "utf8", timeout: 30 * 60 * 1000 },
  );
  if (r.status !== 0 || !existsSync(out))
    return `Word check skipped: faster-whisper didn't run (${(r.stderr || "").trim().split("\n").at(-1) ?? `exit ${r.status}`}).`;
  const result = compare(
    placement.scenes.map((s) => s.script).join(" "),
    JSON.parse(readFileSync(out, "utf8")).join(" "),
  );
  if (!result.differences.length)
    return `Words: all ${result.scriptWords} script words heard, in order (faster-whisper ${CHECK_MODEL}).`;
  return `Words: ${result.matched} of ${result.scriptWords} script words heard in order (faster-whisper ${CHECK_MODEL}). Differences, script → heard: ${result.differences.map((d) => `"${d.script}" → "${d.heard}"`).join(", ")}. Listen to each; a transcript can mishear.`;
}

// ---------- main ----------

const options = parseArgs(process.argv.slice(2));
const video = videoFolder(options.video);
const placementFile = join(video, "edit-ai-vo/voice-placement.json");
const placement = JSON.parse(readFileSync(placementFile, "utf8"));
const target = levels();
for (const s of placement.scenes) {
  const file = join(video, s.clip);
  if (!existsSync(file)) fail(`scene ${s.scene}'s clip, ${shown(file)}, is missing.`);
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
  if (sha !== s.clipSha256)
    fail(
      `scene ${s.scene}'s clip changed since fit.mjs apply. Run apply again, then rebuild and render the picture if the cut moved.`,
    );
}
const picture = options.picture ?? join(video, "edit-ai-vo/renders/picture.mp4");
if (!existsSync(picture))
  fail(
    `no picture at ${shown(picture)}. Render edit-ai-vo/ there with Hyperframes, or name one with --picture.`,
  );
const out =
  options.out ?? join(video, "exports", `${basename(dirname(video))}-${basename(video)}-ai-vo.mp4`);
const srtFile = out.replace(/\.[^./]+$/, "") + ".srt";
for (const file of [out, srtFile])
  if (existsSync(file) && !options.replace)
    fail(`${shown(file)} exists. Pass --replace to replace it, or --out for a new file.`);
const pictureLength = probeDuration(picture);
const notes = [];
if (Math.abs(pictureLength - placement.duration) > 0.05)
  notes.push(
    `The picture runs ${r2(pictureLength)} s, and the fitted cut ${placement.duration} s: render edit-ai-vo/ again after fit.mjs apply and the footage build.`,
  );

const scratch = mkdtempSync(join(tmpdir(), "mix-"));
try {
  console.log(
    `Mixing ${shown(video)}: ${placement.scenes.length} clips over ${clock(placement.duration)}.`,
  );
  const raw = join(scratch, "voice-raw.wav");
  buildTrack(placement, video, raw);
  const voice = join(video, "edit-ai-vo/assets/audio/voiceover.wav");
  const { raw: m, pick } = level(raw, voice, target);
  const dropped = r2(target.lufs - pick.lufs);
  console.log(
    `Level: the raw track measures ${m.I} LUFS as mono; gain ${r2(pick.gain)} dB for ${r2(pick.lufs)} LUFS in stereo${pick.max > 0 ? `, with the limiter at ${target.truePeak} dBTP taking up to ${r2(pick.max)} dB off ${pick.events} peak${pick.events === 1 ? "" : "s"} (${r2((pick.blocks * 5) / 1000)} s in all)` : ", with no limiting"}.`,
  );
  if (dropped > 0)
    console.log(
      `  ${target.lufs} LUFS would need more than ${target.maxLimitDb} dB of limiting, so the level is ${dropped} LU lower.`,
    );
  mkdirSync(dirname(out), { recursive: true });
  const tmpOut = join(scratch, `out${out.match(/\.[^./]+$/)?.[0] ?? ".mp4"}`);
  run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    picture,
    "-i",
    voice,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    String(RATE),
    "-ac",
    "2",
    "-t",
    String(placement.duration),
    "-movflags",
    "+faststart",
    tmpOut,
  ]);
  renameSync(tmpOut, out);
  const final = ebur128(out);
  const subs = subtitles(placement);
  writeFileSync(srtFile, subs.srt);
  console.log(
    `Export: ${shown(out)}, ${r2(probeDuration(out))} s, ${final.I} LUFS integrated, ${final.TP} dBTP, LRA ${final.LRA} LU.`,
  );
  console.log(
    `Subtitles: ${shown(srtFile)}, ${subs.count} cues.${subs.estimated.length ? ` Scene${subs.estimated.length === 1 ? "" : "s"} ${subs.estimated.join(", ")} had no word times, so their cues are spread evenly: check them.` : ""}`,
  );
  console.log(`Voice track: ${shown(voice)}.`);
  for (const note of notes) console.log(`Note: ${note}`);
  if (options.check) console.log(wordCheck(out, placement, scratch));
  console.log(
    "Next: the privacy, sync, and word checks in voiceover-ai.md, then the user's ear. Nothing AI-voiced goes public until the user approves it by listening.",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
