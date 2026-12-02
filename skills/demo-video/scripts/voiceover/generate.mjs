#!/usr/bin/env node
// Generates a video's AI voiceover with ElevenLabs: one clip per scene of its talk track, each with its
// character timings, cached so an unchanged scene is never paid for twice.
//
// Usage, from the videos workspace:
//   node _shared/voiceover/generate.mjs <series>/<slug> [--dry-run] [--only <scenes>] [--budget <credits>]
//                                       [--reroll <scene>] [--no-check]
//   e.g. node _shared/voiceover/generate.mjs quick-tips/install-the-cli --only 1,2
//
//   --dry-run   prints each scene's text as it would be sent and the characters it would send. It calls
//               nothing and reads no key.
//   --only      scene numbers, such as 1,2 or 3-5. The default is every scene.
//   --budget    the most credits this run may spend, 3000 by default. It stops before a request would pass it.
//   --reroll    a new take of the scene with the next seed (its seed plus 1, each time), recorded in run.json.
//               Without --only, it generates only that scene. Repeatable, or a list such as 3,5.
//   --no-check  skips the word check.
//
// The talk track is <video>/plan/voiceover.md: its ```text block of `SCENE N: TITLE (starts at M:SS, …)`
// headers, each followed by the scene's words. Each scene's lines are joined, with the whitespace
// collapsed. A quick aside is wrapped in double parentheses, ((I'm speeding this part up.)): the parentheses
// are never sent, and the aside tag goes before it.
//
// Settings are voiceover.elevenlabs.* in config.local.json. Every key but voiceId has a default:
//   voiceId         the ElevenLabs voice to use (required)
//   model           "eleven_v4"
//   voiceSettings   { "stability": 0.65, "similarity_boost": 0.8 }. A "speed" (0.7 to 1.2) is the
//                   voice's fixed pace, picked by listening; it's sent to models that take it (Multilingual v2,
//                   Turbo, Flash), left out for v3 and v4, which ignore it, and never changed per scene.
//   seed            4242, for every scene
//   languageCode    "en"; "" leaves it out
//   styleTag        "[relaxed, conversational, measured pace]", put before each scene; "" turns it off
//   asideTag        "[short pause] [lighter, quick aside]", put before each aside; "" turns it off
//   asides          [], exact sentences to treat as asides without marking them in the talk track
//   pronunciations  {}, written text to spoken text, such as { "CMDB": "C M D B" }, matched as whole words,
//                   case-sensitive. Applied only to the text sent; captions and the word check use the script.
//   outputFormat    "mp3_44100_192", ElevenLabs' best MP3, which needs its Creator plan or above
// Audio tags are sent only to Eleven v3 and v4 models, which read them; other models would speak them.
// The key is ELEVENLABS_API_KEY in _shared/auth/local/elevenlabs.env, read through config.mjs and never printed.
//
// Each scene is one POST /v1/text-to-speech/<voice>/with-timestamps, in order, with the neighboring scenes'
// text as previous_text and next_text, so the delivery carries across. Written to <video>/audio/ai-vo/:
//   scene-NN.mp3, scene-NN.alignment.json   the scene's current take and its character timings
//   takes/<hash>.*                          every take, named by a hash of the voice, format, and request
//                                           body (sent text, model, settings, seed, language, neighbors):
//                                           the cache
//   run.json                                the settings, and each scene's seed, reroll count, request ID,
//                                           character cost, text hash, and length
// A run that changes a scene's text also changes its neighbors' requests, so their takes go stale. Setting a
// scene's "reroll" in run.json back to an earlier count brings back that seed's take from the cache for free.
//
// The word check: with uv on the PATH, it transcribes each take that has no transcript yet with
// faster-whisper (small.en, on the CPU) and reports words that differ from the script. It never fails on
// them. The first check downloads the package and the model.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { CONFIG_FILE, SECRETS_DIR, WORKSPACE, loadConfig, secrets, setting } from "../config.mjs";

const DEFAULT_BUDGET = 3000;
const USAGE =
  "Usage: node _shared/voiceover/generate.mjs <series>/<slug> [--dry-run] [--only <scenes>] [--budget <credits>] [--reroll <scene>] [--no-check]";
const OPTIONS = `  --dry-run   print each scene's text as sent and the characters it would send; no API call, no key read
  --only      scene numbers, such as 1,2 or 3-5 (default: every scene)
  --budget    the most credits this run may spend (default ${DEFAULT_BUDGET})
  --reroll    a new take of a scene with the next seed, recorded in run.json; alone, it runs only that scene
  --no-check  skip the word check (faster-whisper through uv)`;
const API = "https://api.elevenlabs.io";
const OUT = "audio/ai-vo";
const CHECK_MODEL = "small.en";
const DEFAULTS = {
  model: "eleven_v4",
  voiceSettings: { stability: 0.65, similarity_boost: 0.8 },
  seed: 4242,
  languageCode: "en",
  styleTag: "[relaxed, conversational, measured pace]",
  asideTag: "[short pause] [lighter, quick aside]",
  asides: [],
  pronunciations: {},
  outputFormat: "mp3_44100_192",
};
const HEADER =
  /^SCENE\s+(\d+):\s*(.*?)\s*(?:\((?:starts at\s+)?(\d+):(\d{2}(?:\.\d+)?)\b[^)]*\))?\s*$/;
const TAG_MODELS = /_v[34](?:_|$)/;
const README =
  "Written by _shared/voiceover/generate.mjs. scene-NN.* is each scene's current take; takes/ keeps every take, named by the first 16 characters of its request's hash, and is the cache. A scene's seed is the seed below plus its reroll count; set a reroll back to bring back that seed's take for free.";

const fail = (message) => {
  console.error(`generate: ${message}`);
  process.exit(1);
};
const shown = (path) => {
  const near = relative(process.cwd(), path) || ".";
  return near.startsWith("..") || isAbsolute(near) ? path : near;
};
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const pad2 = (n) => String(n).padStart(2, "0");
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`can't read ${shown(file)}: ${error.message}`);
  }
};
const writeJson = (file, value, indent = 2) => {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, indent) + "\n");
  renameSync(`${file}.tmp`, file);
};

// ---------- arguments ----------

function sceneNumbers(text, flag) {
  const out = [];
  for (const part of String(text)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])];
      if (from > to) fail(`${flag} ${part}: the range runs backward.`);
      for (let n = from; n <= to; n++) out.push(n);
    } else if (/^\d+$/.test(part)) out.push(Number(part));
    else fail(`${flag} takes scene numbers, such as 1,2 or 3-5, not "${part}".`);
  }
  if (!out.length) fail(`${flag} needs scene numbers, such as 1,2 or 3-5.`);
  return out;
}

function parseArgs(argv) {
  const options = { dryRun: false, check: true, budget: DEFAULT_BUDGET, only: null, reroll: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const value = () =>
      eq > 0 ? arg.slice(eq + 1) : (argv[++i] ?? fail(`${flag} needs a value.\n${USAGE}`));
    if (flag === "--help" || flag === "-h") {
      console.log(
        `${USAGE}\n${OPTIONS}\nGenerates one ElevenLabs clip per scene of <video>/plan/voiceover.md into <video>/${OUT}/.`,
      );
      console.log(
        `Config, in config.local.json: voiceover.elevenlabs.voiceId (required), and optionally ${Object.keys(DEFAULTS).join(", ")}.`,
      );
      console.log(
        "Key: ELEVENLABS_API_KEY in _shared/auth/local/elevenlabs.env. This file's header gives each default.",
      );
      process.exit(0);
    } else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--no-check") options.check = false;
    else if (flag === "--only")
      options.only = [...new Set([...(options.only ?? []), ...sceneNumbers(value(), "--only")])];
    else if (flag === "--reroll") options.reroll.push(...sceneNumbers(value(), "--reroll"));
    else if (flag === "--budget") {
      const raw = value();
      const budget = Number(raw);
      if (!Number.isFinite(budget) || budget <= 0)
        fail(`--budget takes a number of credits, not "${raw}".`);
      options.budget = budget;
    } else if (arg.startsWith("-")) fail(`unknown option ${arg}.\n${USAGE}`);
    else if (options.video === undefined) options.video = arg;
    else fail(`unexpected argument ${arg}.\n${USAGE}`);
  }
  if (!options.video) fail(`name the video folder, such as quick-tips/install-the-cli.\n${USAGE}`);
  options.reroll = [...new Set(options.reroll)];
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

// ---------- settings ----------

function readSettings(dryRun) {
  const haveConfig = existsSync(CONFIG_FILE);
  if (!haveConfig && !dryRun) {
    try {
      loadConfig();
    } catch (error) {
      fail(error.message);
    }
  }
  const raw = (key) =>
    key
      .split(".")
      .reduce((v, part) => (v && typeof v === "object" ? v[part] : undefined), loadConfig());
  // An empty string or false turns off a key that allows it; setting() would treat "" as missing.
  const get = (key, fallback, canTurnOff = false) => {
    if (!haveConfig) return fallback;
    const full = `voiceover.elevenlabs.${key}`;
    try {
      if (canTurnOff && (raw(full) === "" || raw(full) === false)) return "";
      return setting(full, fallback);
    } catch (error) {
      fail(error.message);
    }
  };
  const s = {
    voiceId: get("voiceId", null),
    model: get("model", DEFAULTS.model),
    voiceSettings: get("voiceSettings", DEFAULTS.voiceSettings),
    seed: get("seed", DEFAULTS.seed),
    languageCode: get("languageCode", DEFAULTS.languageCode, true),
    styleTag: get("styleTag", DEFAULTS.styleTag, true),
    asideTag: get("asideTag", DEFAULTS.asideTag, true),
    asides: get("asides", DEFAULTS.asides),
    pronunciations: get("pronunciations", DEFAULTS.pronunciations),
    outputFormat: get("outputFormat", DEFAULTS.outputFormat),
    notes: [],
    haveConfig,
  };
  const where = `voiceover.elevenlabs`;
  if (s.voiceId !== null && typeof s.voiceId !== "string")
    fail(`${where}.voiceId must be a voice ID string.`);
  if (typeof s.model !== "string") fail(`${where}.model must be a model ID, such as "eleven_v4".`);
  if (!s.voiceSettings || typeof s.voiceSettings !== "object" || Array.isArray(s.voiceSettings))
    fail(
      `${where}.voiceSettings must be an object, such as ${JSON.stringify(DEFAULTS.voiceSettings)}.`,
    );
  const settings = {};
  for (const name of Object.keys(s.voiceSettings).sort()) {
    const value = s.voiceSettings[name];
    if (name === "speed") {
      // A fixed pace chosen by listening is part of the voice. It is never changed per scene to fit the picture.
      if (typeof value !== "number" || value < 0.7 || value > 1.2)
        fail(`${where}.voiceSettings.speed must be a number from 0.7 to 1.2.`);
      if (/^eleven_v[34]/.test(s.model)) {
        s.notes.push(`${where}.voiceSettings.speed is left out: ${s.model} ignores it.`);
        continue;
      }
      s.notes.push(
        `Speed ${value} is the voice's fixed pace for every scene. The picture fits the voice, never the other way round.`,
      );
    }
    if (typeof value !== "number" && typeof value !== "boolean")
      fail(`${where}.voiceSettings.${name} must be a number or true/false.`);
    settings[name] = value;
  }
  s.voiceSettings = settings;
  if (!Number.isInteger(s.seed) || s.seed < 0 || s.seed > 4294967295)
    fail(`${where}.seed must be a whole number from 0 to 4294967295.`);
  for (const key of ["languageCode", "styleTag", "asideTag", "outputFormat"]) {
    if (typeof s[key] !== "string") fail(`${where}.${key} must be a string.`);
  }
  if (!/^[a-z0-9]+_\d+/.test(s.outputFormat))
    fail(
      `${where}.outputFormat must be an ElevenLabs output format, such as "${DEFAULTS.outputFormat}".`,
    );
  s.ext = s.outputFormat.split("_")[0];
  if (!Array.isArray(s.asides) || !s.asides.every((a) => typeof a === "string" && a.trim()))
    fail(`${where}.asides must be a list of sentences.`);
  s.asides = s.asides.map((a) => a.trim().replace(/\s+/g, " "));
  if (
    !s.pronunciations ||
    typeof s.pronunciations !== "object" ||
    Array.isArray(s.pronunciations) ||
    !Object.values(s.pronunciations).every((v) => typeof v === "string")
  ) {
    fail(
      `${where}.pronunciations must map written text to spoken text, such as { "CMDB": "C M D B" }.`,
    );
  }
  s.tags = TAG_MODELS.test(s.model);
  if (!s.tags && (s.styleTag || s.asideTag))
    s.notes.push(
      `Audio tags are left out: ${s.model} would speak them, and only Eleven v3 and v4 models read them.`,
    );
  if (!s.tags) s.styleTag = s.asideTag = "";
  if (s.languageCode && s.model.startsWith("eleven_multilingual_v2")) {
    s.notes.push(`languageCode is left out: ${s.model} doesn't take one.`);
    s.languageCode = "";
  }
  return s;
}

// ---------- talk track ----------

// Joins pieces of a sentence with spaces, except before closing punctuation.
const joinWords = (pieces) =>
  pieces
    .filter(Boolean)
    .reduce(
      (text, piece) =>
        !text ? piece : /^[,.;:!?)\]]/.test(piece) ? text + piece : `${text} ${piece}`,
      "",
    );

function respell(text, map) {
  const keys = Object.keys(map)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!keys.length) return text;
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = keys
    .map((k) => `${/^\w/.test(k) ? "\\b" : ""}${escape(k)}${/\w$/.test(k) ? "\\b" : ""}`)
    .join("|");
  return text.replace(new RegExp(pattern, "g"), (match) => map[match]);
}

// A scene's text as parts, each an aside or not: (( )) marks first, then config asides.
function partsOf(text, n, asides, found) {
  let parts = [];
  let last = 0;
  for (const m of text.matchAll(/\(\((.+?)\)\)/g)) {
    parts.push({ text: text.slice(last, m.index), aside: false }, { text: m[1], aside: true });
    last = m.index + m[0].length;
  }
  parts.push({ text: text.slice(last), aside: false });
  if (parts.some((p) => /\(\(|\)\)/.test(p.text)))
    fail(`scene ${n} has a (( without its )), or a )) without its ((.`);
  for (const aside of asides) {
    parts = parts.flatMap((p) => {
      const at = p.text.indexOf(aside);
      if (at >= 0 && p.aside) found.add(aside);
      if (at < 0 || p.aside) return [p];
      found.add(aside);
      return [
        { text: p.text.slice(0, at), aside: false },
        { text: aside, aside: true },
        { text: p.text.slice(at + aside.length), aside: false },
      ];
    });
  }
  return parts.map((p) => ({ ...p, text: p.text.trim() })).filter((p) => p.text);
}

function readTalkTrack(file, s) {
  const md = readFileSync(file, "utf8");
  const block = [...md.matchAll(/```text[^\n]*\n([\s\S]*?)```/g)]
    .map((m) => m[1])
    .find((b) => /^SCENE\s+\d+:/m.test(b));
  if (!block)
    fail(
      `${shown(file)} has no \`\`\`text block with "SCENE N: TITLE (starts at M:SS, …)" headers. The voiceover reference's step 1 gives the format.`,
    );
  const scenes = [];
  for (const line of block.split("\n")) {
    const header = line.match(HEADER);
    if (header) {
      const n = Number(header[1]);
      if (scenes.some((sc) => sc.n === n)) fail(`${shown(file)} has two scene ${n}s.`);
      scenes.push({
        n,
        title: header[2].trim(),
        start: header[3] ? Number(header[3]) * 60 + Number(header[4]) : null,
        lines: [],
      });
    } else if (line.trim()) {
      if (!scenes.length) fail(`${shown(file)} has text before its first SCENE header.`);
      scenes.at(-1).lines.push(line.trim());
    }
  }
  const found = new Set();
  const out = scenes.map(({ lines, ...scene }) => {
    const parts = partsOf(lines.join(" ").replace(/\s+/g, " ").trim(), scene.n, s.asides, found);
    if (!parts.length) fail(`scene ${scene.n} in ${shown(file)} has no words.`);
    const script = joinWords(parts.map((p) => p.text));
    const sent = joinWords([
      s.styleTag,
      ...parts.map((p) =>
        p.aside && s.asideTag
          ? `${s.asideTag} ${respell(p.text, s.pronunciations)}`
          : respell(p.text, s.pronunciations),
      ),
    ]);
    return {
      ...scene,
      script,
      sent,
      context: respell(script, s.pronunciations),
      asides: parts.filter((p) => p.aside).length,
      words: tokens(script).length,
    };
  });
  for (const aside of s.asides)
    if (!found.has(aside))
      s.notes.push(
        `The aside "${aside}" from ${"voiceover.elevenlabs.asides"} isn't in the talk track, word for word.`,
      );
  return out;
}

// ---------- ElevenLabs ----------

function redactor(key) {
  return (text) => (key ? String(text).split(key).join("[key]") : String(text));
}

async function synthesize(s, body, key) {
  const redact = redactor(key);
  const url = `${API}/v1/text-to-speech/${encodeURIComponent(s.voiceId)}/with-timestamps?output_format=${encodeURIComponent(s.outputFormat)}`;
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "xi-api-key": key,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (attempt < 3) {
        await sleep(2000 * attempt);
        continue;
      }
      throw new Error(`ElevenLabs didn't answer: ${redact(error.message)}`);
    }
    if (response.ok) {
      const json = await response.json();
      if (!json.audio_base64) throw new Error("ElevenLabs answered without audio.");
      const cost = Number(response.headers.get("character-cost"));
      return {
        json,
        requestId: response.headers.get("request-id"),
        cost: Number.isFinite(cost) && response.headers.has("character-cost") ? cost : null,
      };
    }
    const detail = redact((await response.text()).slice(0, 600));
    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await sleep(3000 * attempt);
      continue;
    }
    const hint =
      response.status === 401
        ? ` ElevenLabs refused the key in ${shown(join(SECRETS_DIR, "elevenlabs.env"))}, or the key lacks Text to Speech access, or the account is out of credits.`
        : response.status === 403
          ? ` ${s.outputFormat} may need a higher ElevenLabs plan; set voiceover.elevenlabs.outputFormat to one yours allows, such as mp3_44100_128.`
          : response.status === 404
            ? ` Check voiceover.elevenlabs.voiceId: the voice must be in this key's account.`
            : "";
    throw new Error(`ElevenLabs returned ${response.status}: ${detail}${hint}`);
  }
}

// ---------- measuring and checking ----------

function durationOf(file, alignment) {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
    { encoding: "utf8" },
  );
  const probed = Number(r.stdout?.trim());
  if (r.status === 0 && Number.isFinite(probed) && probed > 0) return round(probed, 3);
  const ends = alignment?.character_end_times_seconds;
  return ends?.length ? round(ends.at(-1), 3) : null;
}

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
// heard as "Git Hub" or "API" as "A P I", counts as a match.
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
    else if (span) differences.push({ script: span.script.join(" "), heard: span.heard.join(" ") });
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
out = {}
for path in sys.argv[3:]:
    segments, _ = model.transcribe(path, language="en", word_timestamps=True, beam_size=5, condition_on_previous_text=False)
    out[path] = [{"w": w.word.strip(), "s": round(w.start, 2), "e": round(w.end, 2), "p": round(w.probability, 2)} for seg in segments for w in seg.words]
json.dump(out, open(sys.argv[2], "w"))
`;

// Transcribes the takes in one uv run; returns an error message instead of throwing.
function transcribe(files, scratch) {
  if (spawnSync("uv", ["--version"], { stdio: "ignore" }).status !== 0)
    return { skipped: "uv isn't on the PATH" };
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
      scratch,
      ...files,
    ],
    { encoding: "utf8", timeout: 30 * 60 * 1000, maxBuffer: 1 << 26 },
  );
  if (r.status !== 0 || !existsSync(scratch)) {
    const why =
      r.error?.message ??
      (r.stderr || "").trim().split("\n").filter(Boolean).at(-1) ??
      `exit ${r.status}`;
    return { skipped: `faster-whisper didn't run (${why})` };
  }
  const words = JSON.parse(readFileSync(scratch, "utf8"));
  rmSync(scratch, { force: true });
  return { words };
}

// ---------- main ----------

const options = parseArgs(process.argv.slice(2));
const video = videoFolder(options.video);
const videoName = relative(WORKSPACE, video) || video;
const talkTrack = join(video, "plan/voiceover.md");
const s = readSettings(options.dryRun);
const scenes = readTalkTrack(talkTrack, s);
const outDir = join(video, OUT);
const takesDir = join(outDir, "takes");
const logFile = join(outDir, "run.json");
const log = existsSync(logFile) ? readJson(logFile) : null;
const earlier = new Map((log?.scenes ?? []).map((entry) => [entry.scene, entry]));

const numbers = scenes.map((sc) => sc.n);
for (const n of [...(options.only ?? []), ...options.reroll]) {
  if (!numbers.includes(n))
    fail(`scene ${n} isn't in ${shown(talkTrack)}, which has scenes ${numbers.join(", ")}.`);
}
const selected = new Set(options.only ?? (options.reroll.length ? [] : numbers));
for (const n of options.reroll) selected.add(n);

const recipe = {
  voice_id: s.voiceId,
  model_id: s.model,
  voice_settings: s.voiceSettings,
  language_code: s.languageCode || null,
  output_format: s.outputFormat,
  style_tag: s.styleTag,
  aside_tag: s.asideTag,
};
const recipeHash = sha256(JSON.stringify(recipe)).slice(0, 12);

const planned = scenes.map((scene, i) => {
  const reroll = (earlier.get(scene.n)?.reroll ?? 0) + (options.reroll.includes(scene.n) ? 1 : 0);
  const seed = s.seed + reroll;
  const body = { text: scene.sent, model_id: s.model, voice_settings: s.voiceSettings, seed };
  if (s.languageCode) body.language_code = s.languageCode;
  if (scenes[i - 1]) body.previous_text = scenes[i - 1].context;
  if (scenes[i + 1]) body.next_text = scenes[i + 1].context;
  const cacheKey = sha256(
    JSON.stringify({ voice_id: s.voiceId, output_format: s.outputFormat, ...body }),
  );
  const take = join(takesDir, cacheKey.slice(0, 16));
  const cached = [`${take}.json`, `${take}.${s.ext}`, `${take}.alignment.json`].every((f) =>
    existsSync(f),
  );
  const slot =
    scene.start !== null && scenes[i + 1]?.start != null
      ? round(scenes[i + 1].start - scene.start, 2)
      : null;
  return {
    scene,
    reroll,
    seed,
    body,
    cacheKey,
    take,
    cached,
    slot,
    selected: selected.has(scene.n),
  };
});

// The credits per character of this model's latest take, or 1 until a response reports one.
function lastRate() {
  const takes = [...earlier.values()].filter(
    (e) => e.model === s.model && e.characterCost != null && e.characters > 0,
  );
  takes.sort((x, y) => String(x.generatedAt).localeCompare(String(y.generatedAt)));
  const last = takes.at(-1);
  return last ? last.characterCost / last.characters : null;
}

const todo = planned.filter((p) => p.selected);
const toGenerate = todo.filter((p) => !p.cached);
const sendChars = toGenerate.reduce((sum, p) => sum + p.body.text.length, 0);
const knownRate = lastRate();
const estimateOf = (chars, rate) => Math.ceil(chars * (rate ?? 1));
const settingsLine = `Voice ${s.voiceId ?? "(not set: voiceover.elevenlabs.voiceId)"}, ${s.model}, ${JSON.stringify(s.voiceSettings)}, seed ${s.seed}, ${s.languageCode ? `language ${s.languageCode}, ` : ""}${s.outputFormat}.`;

if (options.dryRun) {
  console.log(`Dry run for ${videoName}: nothing is sent, and no key is read.`);
  if (!s.haveConfig) console.log(`No ${shown(CONFIG_FILE)} yet, so these are the defaults.`);
  console.log(
    `Talk track: ${shown(talkTrack)}, ${scenes.length} scenes, ${scenes.reduce((n, sc) => n + sc.words, 0)} words.`,
  );
  console.log(settingsLine);
  console.log(
    `Key file: ${existsSync(join(SECRETS_DIR, "elevenlabs.env")) ? "present" : "missing"}, ${shown(join(SECRETS_DIR, "elevenlabs.env"))}.`,
  );
  for (const note of s.notes) console.log(`Note: ${note}`);
  for (const p of todo) {
    const { scene } = p;
    const status = p.cached ? "cached" : `new, ${p.body.text.length} characters`;
    console.log(
      `\n${pad2(scene.n)} ${scene.title}${scene.start !== null ? ` (${clock(scene.start)})` : ""}: ${scene.words} words${scene.asides ? `, ${scene.asides} aside${scene.asides === 1 ? "" : "s"}` : ""}, seed ${p.seed}${p.reroll ? ` (reroll ${p.reroll})` : ""}, ${status}`,
    );
    console.log(`   ${scene.sent}`);
  }
  const cost =
    knownRate !== null
      ? `about ${estimateOf(sendChars, knownRate)} credits at the last take's ${round(knownRate, 3)} credits per character`
      : `at most ${estimateOf(sendChars, null)} credits, at 1 credit per character; each response reports its real cost`;
  console.log(
    `\n${toGenerate.length} scene${toGenerate.length === 1 ? "" : "s"} to generate, ${sendChars} characters (${todo.length - toGenerate.length} cached): ${cost}. Budget ${options.budget}.`,
  );
  process.exit(0);
}

if (!s.voiceId)
  fail(
    `set voiceover.elevenlabs.voiceId in ${shown(CONFIG_FILE)} to your ElevenLabs voice's ID, by the demo-video skill's references/voiceover-ai.md.`,
  );
for (const note of s.notes) console.log(`Note: ${note}`);
console.log(
  `Voicing ${videoName}, scenes ${todo.map((p) => p.scene.n).join(", ")}. ${settingsLine}`,
);

mkdirSync(takesDir, { recursive: true });
const state = {
  _readme: README,
  video: videoName,
  talkTrack: "plan/voiceover.md",
  voiceId: s.voiceId,
  model: s.model,
  voiceSettings: s.voiceSettings,
  seed: s.seed,
  languageCode: s.languageCode || null,
  outputFormat: s.outputFormat,
  styleTag: s.styleTag,
  asideTag: s.asideTag,
  pronunciations: s.pronunciations,
  credits: { spent: log?.credits?.spent ?? 0, runs: log?.credits?.runs ?? [] },
  scenes: (log?.scenes ?? []).filter((entry) => numbers.includes(entry.scene)),
};
const dropped = (log?.scenes ?? [])
  .filter((entry) => !numbers.includes(entry.scene))
  .map((entry) => entry.scene);
const save = () => {
  state.scenes.sort((x, y) => x.scene - y.scene);
  writeJson(logFile, state);
};

let key;
const apiKey = () => (key ??= secrets("elevenlabs", ["ELEVENLABS_API_KEY"]).ELEVENLABS_API_KEY);
let spent = 0;
let rate = knownRate;
let stopped = null;
const done = [];
const run = { at: new Date().toISOString(), spent: 0, generated: [], cached: [] };

for (const p of todo) {
  const { scene } = p;
  const base = `scene-${pad2(scene.n)}`;
  let meta;
  if (p.cached) {
    meta = readJson(`${p.take}.json`);
    run.cached.push(scene.n);
  } else {
    const chars = p.body.text.length;
    const estimate = estimateOf(chars, rate);
    if (spent + estimate > options.budget) {
      stopped = `Stopped before scene ${scene.n}: its ${rate === null ? "up to " : "about "}${estimate} credits would pass the ${options.budget}-credit budget (${spent} spent this run). The scenes done so far are cached; run again with a larger --budget.`;
      break;
    }
    let answer;
    try {
      answer = await synthesize(s, p.body, apiKey());
    } catch (error) {
      if (run.generated.length) {
        run.spent = spent;
        state.credits.spent += spent;
        state.credits.runs.push(run);
        save();
      }
      fail(`scene ${scene.n}: ${error.message}`);
    }
    const charged = answer.cost ?? chars;
    spent += charged;
    rate = charged / chars;
    meta = {
      scene: scene.n,
      voice_id: s.voiceId,
      output_format: s.outputFormat,
      request: p.body,
      cache_key: p.cacheKey,
      request_id: answer.requestId,
      character_cost: answer.cost,
      generated_at: new Date().toISOString(),
    };
    writeFileSync(`${p.take}.${s.ext}`, Buffer.from(answer.json.audio_base64, "base64"));
    writeFileSync(
      `${p.take}.alignment.json`,
      JSON.stringify({
        alignment: answer.json.alignment ?? null,
        normalized_alignment: answer.json.normalized_alignment ?? null,
      }),
    );
    writeJson(`${p.take}.json`, meta, 1);
    run.generated.push(scene.n);
  }
  copyFileSync(`${p.take}.${s.ext}`, join(outDir, `${base}.${s.ext}`));
  copyFileSync(`${p.take}.alignment.json`, join(outDir, `${base}.alignment.json`));
  const alignment = readJson(`${p.take}.alignment.json`).alignment;
  const durationSeconds = durationOf(join(outDir, `${base}.${s.ext}`), alignment);
  const previous = earlier.get(scene.n);
  const entry = {
    scene: scene.n,
    title: scene.title,
    start: scene.start,
    file: `${base}.${s.ext}`,
    alignment: `${base}.alignment.json`,
    take: relative(outDir, `${p.take}.${s.ext}`),
    model: s.model,
    recipe: recipeHash,
    seed: p.seed,
    reroll: p.reroll,
    requestId: meta.request_id,
    characterCost: meta.character_cost,
    characters: p.body.text.length,
    generatedAt: meta.generated_at,
    textHash: sha256(p.body.text).slice(0, 16),
    cacheKey: p.cacheKey,
    words: scene.words,
    durationSeconds,
    wordsPerMinute: durationSeconds ? Math.round((scene.words / durationSeconds) * 60) : null,
    slotSeconds: p.slot,
    script: scene.script,
    sentText: p.body.text,
    check: previous?.cacheKey === p.cacheKey ? (previous.check ?? null) : null,
  };
  state.scenes = state.scenes.filter((e) => e.scene !== scene.n).concat(entry);
  save();
  done.push({ p, entry, cached: p.cached });
  console.log(
    `  ${pad2(scene.n)} ${p.cached ? "cached" : `generated, ${meta.character_cost ?? "unknown"} credits`}: ${durationSeconds ?? "?"} s`,
  );
}

run.spent = spent;
if (run.generated.length || run.cached.length) {
  state.credits.spent += spent;
  state.credits.runs.push(run);
  save();
}

// The word check, for each take without a transcript yet.
let checkNote = options.check ? null : "Word check skipped (--no-check).";
if (options.check) {
  const unchecked = done.filter(({ p }) => !existsSync(`${p.take}.words.json`));
  if (unchecked.length) {
    console.log(
      `Checking words in ${unchecked.length} take${unchecked.length === 1 ? "" : "s"} with faster-whisper ${CHECK_MODEL}…`,
    );
    const result = transcribe(
      unchecked.map(({ p }) => `${p.take}.${s.ext}`),
      join(takesDir, ".transcribe.json"),
    );
    if (result.skipped) checkNote = `Word check skipped: ${result.skipped}.`;
    else
      for (const { p } of unchecked)
        writeJson(
          `${p.take}.words.json`,
          { model: CHECK_MODEL, words: result.words[`${p.take}.${s.ext}`] ?? [] },
          1,
        );
  }
  for (const item of done) {
    const wordsFile = `${item.p.take}.words.json`;
    if (!existsSync(wordsFile)) continue;
    const heard = readJson(wordsFile)
      .words.map((w) => w.w)
      .join(" ");
    item.entry.check = { model: CHECK_MODEL, ...compare(item.p.scene.script, heard) };
  }
  save();
}

// Report.
console.log(
  `\n${videoName}: ${run.generated.length} generated for ${spent} credits (budget ${options.budget}), ${run.cached.length} cached. Clips in ${shown(outDir)}/.`,
);
for (const { p, entry } of done) {
  const fit =
    entry.slotSeconds !== null && entry.durationSeconds
      ? `; picture slot ${entry.slotSeconds} s, so the voice runs ${round(Math.abs(entry.durationSeconds - entry.slotSeconds), 1)} s ${entry.durationSeconds > entry.slotSeconds ? "longer" : "shorter"}`
      : "";
  const check = entry.check
    ? entry.check.differences.length
      ? `; words: ${entry.check.matched} of ${entry.check.scriptWords} match, differences ${entry.check.differences.map((d) => `"${d.script}" heard as "${d.heard}"`).join(", ")}`
      : `; words: all ${entry.check.scriptWords} match`
    : "";
  console.log(
    `  ${pad2(p.scene.n)} ${p.scene.title}: ${entry.durationSeconds ?? "?"} s, ${entry.words} words, ${entry.wordsPerMinute ?? "?"} wpm${fit}${check}`,
  );
}
if (checkNote) console.log(checkNote);
if (stopped) console.log(stopped);

const current = new Set(done.map(({ p }) => p.scene.n));
const stale = planned
  .filter(
    (p) =>
      !current.has(p.scene.n) &&
      earlier.get(p.scene.n) &&
      earlier.get(p.scene.n).cacheKey !== p.cacheKey,
  )
  .map((p) => p.scene.n);
if (stale.length)
  console.log(
    `Stale: scene${stale.length === 1 ? "" : "s"} ${stale.join(", ")}, whose text, a neighbor, or a setting changed since the take. Run again with --only ${stale.join(",")}.`,
  );
const missing = planned
  .filter((p) => !state.scenes.some((e) => e.scene === p.scene.n))
  .map((p) => p.scene.n);
if (missing.length && !stopped)
  console.log(`Not generated yet: scene${missing.length === 1 ? "" : "s"} ${missing.join(", ")}.`);
const recipes = new Set(state.scenes.map((e) => e.recipe));
if (recipes.size > 1)
  console.log(
    `Mixed: the takes use ${recipes.size} different voices, models, settings, or tags. Regenerate them in one sitting, so every scene sounds alike.`,
  );
if (dropped.length)
  console.log(
    `Dropped from run.json: scene${dropped.length === 1 ? "" : "s"} ${dropped.join(", ")}, no longer in the talk track. Their takes stay in takes/.`,
  );
console.log(
  "Listen to every clip. Nothing AI-voiced goes public until the user approves it by ear.",
);
if (stopped) process.exit(1);
