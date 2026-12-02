// Re-voices a video's AI voiceover clips through the user's trained voice clone, with ElevenLabs
// speech-to-speech, so the clips keep the delivery of the text-to-speech take and gain the trained voice.
// One user's recipe (2026-10-06): an Eleven v4 take, lowered toward their pitch, then re-voiced through
// their professional clone, which is trained on Multilingual v2 but not v4.
//
// Usage, from the videos workspace, after generate.mjs and before fit.mjs apply:
//   node _shared/voiceover/revoice.mjs <series>/<slug> [--only 2,5] [--dry-run] [--budget 4000]
//
//   --only     re-voice only these scenes
//   --dry-run  list what it would send and its estimated cost, and send nothing
//   --budget   the most credits one run may spend; default 4000. It stops before a request would pass it.
//
// For each <video>/audio/ai-vo/scene-NN.mp3 that generate.mjs wrote:
//   1. Keeps the text-to-speech take as audio/ai-vo/tts/scene-NN.mp3.
//   2. Shifts its pitch by voiceover.revoice.preShift (a ratio; 0.84 is about 3 semitones down) with the
//      same duration, then sends it to POST /v1/speech-to-speech/<voice> with the model, settings, and seed.
//   3. Writes the result over scene-NN.mp3. The alignment file stays as it is: speech-to-speech keeps the
//      take's timing, and the report flags any clip whose length moved by more than 0.15 s.
// revoice-takes/ caches every result, keyed by the source take and the settings, so a rerun is free.
// revoice.json records each scene's source, result, settings, and cost. A scene whose clip is already its
// recorded result is skipped, so run it after every generate.mjs run: generate.mjs writes the
// text-to-speech takes back over scene-NN.mp3.
//
// Config, in config.local.json, under voiceover.revoice (no block means nothing to do):
//   voiceId        the trained voice to re-voice through (required)
//   model          default eleven_multilingual_sts_v2
//   voiceSettings  default { "stability": 0.5, "similarity_boost": 1.0 }
//   seed           default 4242
//   preShift       pitch ratio applied before re-voicing; default 1 (none)
//   outputFormat   default mp3_44100_192
// Needs ffmpeg and ffprobe on the PATH, and ELEVENLABS_API_KEY in _shared/auth/local/elevenlabs.env.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { secrets, setting } from "../config.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSPACE = resolve(HERE, "..", "..");
const API = "https://api.elevenlabs.io";

const args = process.argv.slice(2);
const target = args.find(
  (a) =>
    !a.startsWith("--") &&
    !/^\d[\d,]*$/.test(a) &&
    args[args.indexOf(a) - 1] !== "--budget" &&
    args[args.indexOf(a) - 1] !== "--only",
);
const flag = (name) => args.includes(name);
const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
if (!target) {
  console.log(
    "Usage: node _shared/voiceover/revoice.mjs <series>/<slug> [--only 2,5] [--dry-run] [--budget 4000]",
  );
  process.exit(1);
}
const only = value("--only", null)
  ?.split(",")
  .map((n) => Number(n));
const dryRun = flag("--dry-run");
const budget = Number(value("--budget", 4000));

const cfg = setting("voiceover.revoice", null);
if (!cfg) {
  console.log("No voiceover.revoice in config.local.json, so there's nothing to re-voice.");
  process.exit(0);
}
if (!cfg.voiceId) throw new Error("voiceover.revoice.voiceId is required.");
const s = {
  voiceId: cfg.voiceId,
  model: cfg.model ?? "eleven_multilingual_sts_v2",
  voiceSettings: cfg.voiceSettings ?? { stability: 0.5, similarity_boost: 1.0 },
  seed: cfg.seed ?? 4242,
  preShift: cfg.preShift ?? 1,
  outputFormat: cfg.outputFormat ?? "mp3_44100_192",
};
const settingsKey = JSON.stringify(s);

const dir = join(WORKSPACE, target, "audio", "ai-vo");
if (!existsSync(dir)) throw new Error(`No ${target}/audio/ai-vo. Run generate.mjs first.`);
const ttsDir = join(dir, "tts");
const cacheDir = join(dir, "revoice-takes");
const manifestFile = join(dir, "revoice.json");
const manifest = existsSync(manifestFile)
  ? JSON.parse(readFileSync(manifestFile, "utf8"))
  : { scenes: {} };
manifest._readme =
  "Written by _shared/voiceover/revoice.mjs. Each scene's source (the text-to-speech take, kept in tts/), its re-voiced result (now scene-NN.mp3), the settings, and the cost. revoice-takes/ is the cache.";

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const duration = (file) =>
  Number(
    execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      file,
    ])
      .toString()
      .trim(),
  );
const sampleRate = (file) =>
  Number(
    execFileSync("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=sample_rate",
      "-of",
      "csv=p=0",
      file,
    ])
      .toString()
      .trim(),
  );

// Only the scenes generate.mjs lists in run.json; a clip left over from an older, longer talk track is skipped.
const runFile = join(dir, "run.json");
const inRun = existsSync(runFile)
  ? new Set((JSON.parse(readFileSync(runFile, "utf8")).scenes ?? []).map((sc) => Number(sc.scene)))
  : null;
const scenes = readdirSync(dir)
  .map((f) => f.match(/^scene-(\d+)\.mp3$/))
  .filter(Boolean)
  .map((m) => m[1])
  .filter((n) => {
    if (inRun && !inRun.has(Number(n))) {
      console.log(
        `  ${n}: skipped; not a scene in run.json (a leftover clip from an older talk track)`,
      );
      return false;
    }
    return !only || only.includes(Number(n));
  })
  .sort();
if (!scenes.length) throw new Error(`No scene clips in ${target}/audio/ai-vo.`);

const key = dryRun ? null : secrets("elevenlabs", ["ELEVENLABS_API_KEY"]).ELEVENLABS_API_KEY;
mkdirSync(ttsDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });
console.log(
  `Re-voicing ${target}: voice ${s.voiceId}, ${s.model}, ${JSON.stringify(s.voiceSettings)}, seed ${s.seed}, pre-shift ${s.preShift}.`,
);

let spent = 0;
let flagged = 0;
for (const n of scenes) {
  const clip = join(dir, `scene-${n}.mp3`);
  const current = sha(clip);
  const entry = manifest.scenes[n];
  if (entry && entry.revoiced === current && entry.settings === settingsKey) {
    console.log(`  ${n}: already re-voiced`);
    continue;
  }
  // The clip on disk is a text-to-speech take (fresh from generate.mjs, or re-voiced with other settings).
  const source = entry && entry.revoiced === current ? entry.source : current;
  const sourceFile = entry && entry.revoiced === current ? join(ttsDir, `scene-${n}.mp3`) : clip;
  if (!existsSync(sourceFile))
    throw new Error(
      `Scene ${n}'s text-to-speech take is missing from tts/. Run generate.mjs again.`,
    );
  const cacheKey = createHash("sha256")
    .update(source + settingsKey)
    .digest("hex")
    .slice(0, 16);
  const cached = join(cacheDir, `${cacheKey}.mp3`);
  const seconds = duration(sourceFile);
  if (dryRun) {
    console.log(`  ${n}: ${existsSync(cached) ? "cached" : `would send ${seconds.toFixed(1)} s`}`);
    continue;
  }
  if (sourceFile === clip) copyFileSync(clip, join(ttsDir, `scene-${n}.mp3`));
  let cost = 0;
  if (!existsSync(cached)) {
    const estimate = Math.ceil(seconds * 12);
    if (spent + estimate > budget) {
      console.log(
        `  ${n}: stopped; about ${estimate} more credits would pass the ${budget}-credit budget. Rerun with --budget.`,
      );
      break;
    }
    const tmp = join(tmpdir(), `revoice-${process.pid}-${n}.mp3`);
    const rate = sampleRate(sourceFile);
    const filter =
      s.preShift === 1
        ? "anull"
        : `asetrate=${rate}*${s.preShift},aresample=${rate},atempo=${(1 / s.preShift).toFixed(6)}`;
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      join(ttsDir, `scene-${n}.mp3`),
      "-af",
      filter,
      "-c:a",
      "libmp3lame",
      "-b:a",
      "192k",
      tmp,
    ]);
    const form = new FormData();
    form.append("audio", new Blob([readFileSync(tmp)], { type: "audio/mpeg" }), `scene-${n}.mp3`);
    form.append("model_id", s.model);
    form.append("voice_settings", JSON.stringify(s.voiceSettings));
    form.append("seed", String(s.seed));
    let res;
    for (let attempt = 0; attempt < 5; attempt++) {
      res = await fetch(
        `${API}/v1/speech-to-speech/${encodeURIComponent(s.voiceId)}?output_format=${s.outputFormat}`,
        { method: "POST", headers: { "xi-api-key": key }, body: form },
      );
      if (res.status !== 429 && res.status < 500) break;
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
    }
    rmSync(tmp, { force: true });
    if (!res.ok)
      throw new Error(
        `Speech-to-speech failed for scene ${n}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`,
      );
    cost = Number(res.headers.get("character-cost") ?? 0);
    spent += cost;
    writeFileSync(cached, Buffer.from(await res.arrayBuffer()));
  }
  copyFileSync(cached, clip);
  const moved = duration(clip) - seconds;
  if (Math.abs(moved) > 0.15) flagged++;
  manifest.scenes[n] = {
    source,
    revoiced: sha(clip),
    settings: settingsKey,
    cost: cost || entry?.cost || 0,
    lengthChange: Number(moved.toFixed(3)),
  };
  console.log(
    `  ${n}: re-voiced${cost ? `, ${cost} credits` : " from the cache"}, length ${moved >= 0 ? "+" : ""}${moved.toFixed(2)} s${Math.abs(moved) > 0.15 ? "  ← check the timing" : ""}`,
  );
}
if (!dryRun) writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(
  `Spent ${spent} credits.${flagged ? ` ${flagged} clip(s) changed length by more than 0.15 s; check their timing.` : ""}`,
);
