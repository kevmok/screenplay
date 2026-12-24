import { afterAll } from "vitest";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { Effect } from "effect";
import { render, RenderLayer, type RenderResult } from "../src/compositor/render.js";
import {
  clipKey,
  speakLines,
  speechCommand,
  speechEngine,
  type VoiceClips,
  type Voiceover,
} from "../src/compositor/voiceover.js";
import type { RenderError } from "../src/errors.js";
import { resolveFfmpeg } from "../src/ffmpeg.js";
import { manifest } from "./helpers.js";

const FAKE = join(import.meta.dirname, "fixtures", "fake-tts.mjs");

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "screenplay-voiceover-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What the fake engine was run with, one entry per run. */
const calls = (log: string): { argv: string[]; stdin: string }[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];

const speak = (texts: string[], vo: Voiceover, cache: string) => {
  const lines: string[] = [];
  return speakLines(texts, vo, cache, (m) => lines.push(m)).pipe(
    Effect.map((clips) => ({ clips, lines })),
    Effect.provide(RenderLayer),
  );
};

describe("speaking lines with a command", () => {
  /** A line a shell would run something of. */
  const pwned = () => join(root, "PWNED");
  const tricky = () =>
    `It's "quoted" $(touch ${pwned()}) \`touch ${pwned()}\`; touch ${pwned()} {out}`;
  let first: { clips: VoiceClips; lines: string[] };
  let again: { clips: VoiceClips; lines: string[] };
  let piped: { clips: VoiceClips; lines: string[] };
  let failures: Record<string, string>;
  let log: string, pipedLog: string, cache: string;

  beforeAll(
    () =>
      Effect.gen(function* () {
        log = join(root, "args.jsonl");
        pipedLog = join(root, "piped.jsonl");
        cache = join(root, "cache");
        const vo: Voiceover = {
          volume: 1,
          captions: true,
          command: [process.execPath, FAKE, log, "{out}", "{text}"],
        };
        first = yield* speak(["Hello", tricky()], vo, cache);
        again = yield* speak(["Hello", tricky()], vo, cache);
        // Written as one string, with the line on stdin.
        piped = yield* speak(
          [tricky()],
          {
            volume: 1,
            captions: true,
            command: `'${process.execPath}' "${FAKE}" ${pipedLog} {out}`,
          },
          join(root, "piped"),
        );
        const failed = (command: string[]) =>
          speak(["Hi"], { volume: 1, captions: true, command }, join(root, "failed")).pipe(
            Effect.flip,
            Effect.map((e) => (e as RenderError).message),
          );
        failures = {
          exits: yield* failed([
            process.execPath,
            "-e",
            "process.stderr.write('no model at en.onnx'); process.exit(3)",
            "{out}",
          ]),
          missing: yield* failed(["screenplay-no-such-tts", "{out}"]),
          silent: yield* failed([process.execPath, "-e", "0", "{out}"]),
        };
      }),
    30_000,
  );

  it("gives each line a clip as long as the engine spoke it", () => {
    assert.strictEqual(first.clips.size, 2);
    assert.closeTo(first.clips.get("Hello")!.ms, 5 * 50, 2);
    assert.closeTo(first.clips.get(tricky())!.ms, tricky().length * 50, 2);
    const engine = speechEngine({
      volume: 1,
      captions: true,
      command: [process.execPath, FAKE, log, "{out}", "{text}"],
    });
    assert.ok(!("error" in engine));
    assert.strictEqual(
      first.clips.get("Hello")!.file,
      join(cache, `${clipKey(engine, {}, "Hello")}.wav`),
    );
    assert.deepStrictEqual(
      readdirSync(cache).sort(),
      [...first.clips.values()].map((c) => c.file.slice(cache.length + 1)).sort(),
    );
  });

  it("speaks nothing a second time: every clip comes from the cache", () => {
    assert.strictEqual(calls(log).length, 2);
    assert.deepStrictEqual(again.clips, first.clips);
    assert.include(again.lines.at(-1)!, `0 spoken now and 2 from the cache in ${cache}`);
    assert.include(first.lines.at(-1)!, "2 spoken now and 0 from the cache");
  });

  it("hands the line over as one argument or on stdin, never through a shell", () => {
    const run = calls(log).find((c) => c.argv.at(-1) !== "Hello")!;
    assert.strictEqual(run.argv.length, 3);
    assert.strictEqual(run.argv[2], tricky());
    const stdin = calls(pipedLog);
    assert.strictEqual(stdin.length, 1);
    assert.strictEqual(stdin[0].argv.length, 2);
    assert.strictEqual(stdin[0].stdin, tricky());
    assert.closeTo(piped.clips.get(tricky())!.ms, tricky().length * 50, 2);
    assert.isFalse(existsSync(pwned()));
  });

  it("fails with what the engine said, or why it could not run", () => {
    assert.match(failures.exits, /exited with 3: no model at en\.onnx/);
    assert.match(failures.missing, /Could not start voiceover\.command screenplay-no-such-tts/);
    assert.match(
      failures.silent,
      /finished without writing .*\.out\.wav\. Its command must write the line's audio to \{out\}/,
    );
  });
});

/** A recording on disk, with small frames and these events. */
function recording(name: string, seconds: number, events: Parameters<typeof manifest>[0]) {
  const dir = join(root, name);
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = manifest(events, {
    duration: seconds * 1000,
    config: {
      output: { width: 320, height: 180, fps: 30, workers: 2 },
      frame: { background: "#203040" },
    },
  });
  const canvas = createCanvas(192, 108);
  const ctx = canvas.getContext("2d");
  const files = Array.from({ length: 6 }, (_, i) => {
    ctx.fillStyle = `hsl(${i * 50}, 60%, 60%)`;
    ctx.fillRect(0, 0, 192, 108);
    return canvas.toBuffer("image/jpeg");
  });
  m.frames.forEach((f, i) =>
    writeFileSync(join(dir, "frames", f.file), files[Math.floor(i / 10) % files.length]),
  );
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
  return dir;
}

/** ffmpeg's report on a file: its streams and duration. */
const probe = (file: string) =>
  spawnSync(resolveFfmpeg(), ["-hide_banner", "-i", file], { encoding: "utf8" }).stderr;

/** Mean loudness of a stretch of a file's audio, dB. */
const loudness = (file: string, from: number, seconds: number) => {
  const out = spawnSync(
    resolveFfmpeg(),
    [
      "-hide_banner",
      "-ss",
      String(from),
      "-t",
      String(seconds),
      "-i",
      file,
      "-vn",
      "-af",
      "volumedetect",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  ).stderr;
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(out)![1]);
};

describe("a render with a voiceover", () => {
  let dir: string;
  let res: RenderResult;
  let again: string[];
  let lines: string[];
  let saved: unknown;
  /** What ffmpeg reports of the files, and the music's loudness under the line and after it. */
  let measured: { voiced: string; again: string; under: number; after: number };

  beforeAll(
    () =>
      Effect.gen(function* () {
        const music = join(root, "music.wav");
        execFileSync(resolveFfmpeg(), [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=220:duration=8",
          "-ac",
          "1",
          music,
        ]);
        // The cursor moves at 1 s; the line (60 characters, so 3 s) has to hold the video there.
        const line = "This caption is spoken for three seconds by the fake engine.";
        dir = recording("voiced", 3, [
          { type: "mouse", t: 0, x: 200, y: 200 },
          { type: "caption", t: 200, text: line },
          { type: "mouse", t: 1000, x: 900, y: 500 },
          { type: "mouse", t: 3000, x: 1600, y: 900 },
        ]);
        lines = [];
        // Silent speech, so what is heard under the line is the music alone: ducked.
        const config = {
          voiceover: {
            command: [process.execPath, FAKE, join(root, "render.jsonl"), "{out}", "{text}"],
            volume: 0,
          },
          audio: { music, fadeOut: 200 },
        };
        res = yield* render({
          recordingDir: dir,
          outputs: [{ file: join(dir, "voiced.mp4") }, { file: join(dir, "voiced.gif") }],
          config,
          contactSheet: false,
          log: (m) => lines.push(m),
        });
        saved = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig
          ?.voiceover;
        again = [];
        yield* render({
          recordingDir: dir,
          outFile: join(dir, "again.mp4"),
          contactSheet: false,
          log: (m) => again.push(m),
        });
        // The line runs from 0.2 s to 3.2 s; the music is back up by 3.6 s.
        const mp4 = join(dir, "voiced.mp4");
        measured = {
          voiced: probe(mp4),
          again: probe(join(dir, "again.mp4")),
          under: loudness(mp4, 1, 1.5),
          after: loudness(mp4, 3.8, 1.2),
        };
      }).pipe(Effect.provide(RenderLayer)),
    60_000,
  );

  it("holds the video for the line, so it runs longer than the take", () => {
    // 200 ms in, 3 s of speech and the gap: the video waits 2.45 s where the cursor moves.
    assert.closeTo(res.durationMs, 3000 + 2450, 40);
    assert.match(measured.voiced, /Duration: 00:00:05\.4/);
  });

  it("mixes the speech into the video's audio, and ducks the music under it", () => {
    assert.match(measured.voiced, /Audio: aac/);
    // 0.3 of the volume is about 10.5 dB down.
    assert.ok(
      measured.after - measured.under > 8,
      `music under the line ${measured.under} dB, after it ${measured.after} dB`,
    );
  });

  it("leaves a GIF out of it, and says so once", () => {
    assert.strictEqual(lines.filter((l) => /A GIF has no sound/.test(l)).length, 1);
    assert.match(
      lines.find((l) => /A GIF has no sound/.test(l))!,
      /voiced\.gif leaves the voiceover and any music and sound cues out/,
    );
  });

  it("saves the voiceover with the look, so the next render speaks it again, from the cache", () => {
    assert.deepStrictEqual((saved as { volume: number }).volume, 0);
    assert.include(
      again.find((l) => l.startsWith("Voiceover:"))!,
      "0 spoken now and 1 from the cache",
    );
    assert.match(measured.again, /Duration: 00:00:05\.4/);
  });
});

it("requests mono PCM directly for say WAV clips and keeps AIFF as fallback", () => {
  const cmd = speechCommand({ kind: "say" }, { volume: 1, captions: true }, "Hi", "part.wav");
  assert.ok("args" in cmd);
  assert.includeMembers(cmd.args, [
    "--file-format=WAVE",
    "--data-format=LEI16@48000",
    "--channels=1",
  ]);
  const fallback = speechCommand({ kind: "say" }, { volume: 1, captions: true }, "Hi", "out.aiff");
  assert.ok("args" in fallback);
  assert.notInclude(fallback.args, "--file-format=WAVE");
});

describe.skipIf(process.platform !== "darwin")("speaking lines with macOS say", () => {
  let spoken: { clips: VoiceClips; lines: string[] };
  beforeAll(
    () =>
      Effect.gen(function* () {
        spoken = yield* speak(
          ["-v starts like a flag, and is still read out."],
          { volume: 1, captions: true, rate: 220 },
          join(root, "say"),
        );
      }),
    30_000,
  );

  it("speaks a line into a clip of the length it took", () => {
    const clip = spoken.clips.get("-v starts like a flag, and is still read out.")!;
    assert.isAbove(clip.ms, 1000);
    assert.isBelow(clip.ms, 8000);
    assert.include(spoken.lines.at(-1)!, "1 line with say (220 wpm), 1 spoken now");
  });
});
