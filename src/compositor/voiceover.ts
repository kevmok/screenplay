/**
 * Voiceover: a take's captions and `s.say()` lines, spoken by a text-to-speech engine on this
 * machine at render time and mixed under the video. Nothing leaves the machine. The engine is
 * macOS `say`, or a command the look names (a local Piper or espeak-ng), run without a shell.
 *
 * A clip's length is known only once it is spoken, so the render speaks every line first, keeping
 * each clip in the take's `voiceover/` folder under a hash of what made it, and plans after. A
 * line starts when its event happens. When it would still be speaking as the next line or the
 * next action begins, or as the take ends, the video holds still on that frame until the line is
 * done: nothing is sped up, and no line is cut off or talked over.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Stream } from "effect";
import { isPlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { resolveVoiceover } from "../config.js";
import { RenderError, messageOf, type FfmpegError } from "../errors.js";
import { Ffmpeg } from "../ffmpeg.js";
import type { RecordedEvent, ScenarioConfig, VoiceoverConfig } from "../types.js";
import { sourceToOut, type KeptRange } from "./plan.js";

/** A voiceover setting, filled out. */
export type Voiceover = NonNullable<ReturnType<typeof resolveVoiceover>>;

/** An event the voiceover speaks. */
export type SpokenEvent =
  | Extract<RecordedEvent, { type: "caption" }>
  | Extract<RecordedEvent, { type: "say" }>;

/** One spoken line on disk. */
export interface VoiceClip {
  file: string;
  /** Its length, ms. */
  ms: number;
}

/** Each line's clip, by its words. */
export type VoiceClips = ReadonlyMap<string, VoiceClip>;

/** The breath after a line before the next line or action, ms. */
export const SPEECH_GAP = 250;

/** The music under speech: this share of its own volume, reached as the line starts, back after it ends. */
export const DUCK = 0.3,
  DUCK_DOWN = 0.15,
  DUCK_UP = 0.4;

/** What a voiceover speaks, in the order it comes: every `s.say()`, and each caption's words unless `captions` is false. */
export function spokenLines(
  events: RecordedEvent[],
  vo: Voiceover,
): { event: SpokenEvent; text: string }[] {
  return [...events]
    .sort((a, b) => a.t - b.t)
    .flatMap((e) => {
      if (e.type === "say" || (e.type === "caption" && vo.captions)) {
        const text = e.text?.trim();
        return text ? [{ event: e, text }] : [];
      }
      return [];
    });
}

/** Every distinct line the plans of `manifests` speak, for the voiceover to make before planning. */
export const linesToSpeak = (
  manifests: { events: RecordedEvent[] }[],
  cfg: ScenarioConfig,
): string[] => {
  const vo = resolveVoiceover(cfg.voiceover);
  return vo
    ? [...new Set(manifests.flatMap((m) => spokenLines(m.events, vo).map((l) => l.text)))]
    : [];
};

/** A line, placed in ms of the body of the video once it holds for speech. */
export interface SpeechLine {
  event: SpokenEvent;
  text: string;
  start: number;
  end: number;
  file: string;
}

export interface SpeechPlan {
  lines: SpeechLine[];
  /** Where the video holds still so a line can finish: `at` is ms of the body as it plays without holds. */
  holds: { at: number; ms: number }[];
}

/**
 * Where each line in `events` is spoken, and where the video has to hold for it. `ranges` and
 * `body` are the timeline without holds. A line holds the video before whatever comes first after
 * it: the next line, the next action (the cursor moving, a click, a key, a scroll, a new page), or
 * the end of the take. It holds only as long as it needs to finish with {@link SPEECH_GAP} to spare.
 *
 * A held frame never catches the camera mid-move. `busy` is when the camera moves, in source ms
 * (`cameraBusyWindows` with no margin), and a hold that would fall inside a move is made before the move
 * instead, the line starting with it if the move began first. Only when that would put it before
 * the line ahead does the hold wait for the move to end.
 */
export function planSpeech(
  events: RecordedEvent[],
  ranges: KeptRange[],
  body: number,
  vo: Voiceover,
  clips: VoiceClips,
  busy: [number, number][] = [],
): SpeechPlan {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  // One set before the recording starts is spoken with its first frame; one after it ends never is.
  const outAt = (e: RecordedEvent) =>
    ranges.length && e.t < ranges[0].srcStart ? 0 : sourceToOut(ranges, e.t);
  const actions = actionTimes(sorted, outAt);
  const wanted = new Set(spokenLines(sorted, vo).map((l) => l.event));
  const lines: { event: SpokenEvent; text: string; at: number; index: number }[] = [];
  for (const [index, e] of sorted.entries()) {
    if (!wanted.has(e as SpokenEvent)) continue;
    const at = outAt(e);
    if (at !== null)
      lines.push({ event: e as SpokenEvent, text: (e as SpokenEvent).text!.trim(), at, index });
  }

  const moves = cameraMoves(busy, ranges, body);
  const planned: SpeechLine[] = [];
  const holds: SpeechPlan["holds"] = [];
  // Every earlier hold comes before this line, so a line's place is its own plus all of them.
  let shift = 0;
  // Nothing of this line may move before the line ahead of it or its hold.
  let floor = 0;
  for (const [i, line] of lines.entries()) {
    const clip = clips.get(line.text);
    // render speaks every line before it plans, so this is for callers that don't.
    if (!clip) throw new Error(`The voiceover has no clip for ${JSON.stringify(line.text)}.`);
    const action = actions.find((a) => a.index > line.index);
    const next = Math.min(lines[i + 1]?.at ?? body, action?.at ?? body, body);
    const move = moves.find(([a, b]) => a < next && next < b);
    const at = !move
      ? next
      : move[0] >= floor
        ? move[0]
        : Math.min(move[1], lines[i + 1]?.at ?? body);
    const from = Math.min(line.at, at);
    const start = from + shift;
    const end = start + clip.ms;
    const need = end + SPEECH_GAP - (Math.max(at, next) + shift);
    if (need > 0) {
      holds.push({ at, ms: need });
      shift += need;
    }
    floor = Math.max(from, need > 0 ? at : 0);
    planned.push({ event: line.event, text: line.text, start, end, file: clip.file });
  }
  return { lines: planned, holds };
}

/** Camera moves in ms of the body without holds, overlapping ones joined. */
function cameraMoves(
  busy: [number, number][],
  ranges: KeptRange[],
  body: number,
): [number, number][] {
  const out: [number, number][] = [];
  const at = (t: number, fallback: number) =>
    ranges.length && t < ranges[0].srcStart ? 0 : (sourceToOut(ranges, t) ?? fallback);
  for (const [a, b] of [...busy].sort((x, y) => x[0] - y[0])) {
    const span: [number, number] = [at(a, body), at(b, body)];
    const last = out.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else if (span[1] > span[0]) out.push(span);
  }
  return out;
}

/**
 * When something happens on the page that a line must not talk over, in the body's ms, by event.
 * A cursor sample where the cursor already was is not one: recording logs it as it starts and
 * resumes. Nor is the address logged again as recording starts.
 */
function actionTimes(
  sorted: RecordedEvent[],
  outAt: (e: RecordedEvent) => number | null,
): { index: number; at: number }[] {
  const out: { index: number; at: number }[] = [];
  let cursor: { x: number; y: number } | undefined;
  let url: string | undefined;
  for (const [index, e] of sorted.entries()) {
    let acts = false;
    if (e.type === "mouse") {
      acts = cursor !== undefined && (cursor.x !== e.x || cursor.y !== e.y);
      cursor = { x: e.x, y: e.y };
    } else if (e.type === "url") {
      acts = url !== undefined && url !== e.url;
      url = e.url;
    } else if (
      e.type === "mousedown" ||
      e.type === "mouseup" ||
      e.type === "key" ||
      e.type === "scroll"
    ) {
      acts = true;
    }
    const at = acts ? outAt(e) : null;
    if (at !== null) out.push({ index, at });
  }
  return out;
}

/**
 * The music's volume through the video: `base`, ducked to {@link DUCK} of it under each line of
 * speech (`at` and `ms` in ms of the video), ramping down over {@link DUCK_DOWN} s before a line
 * and back up over {@link DUCK_UP} s after it. An ffmpeg `volume` filter, evaluated per frame.
 */
export function duckedVolume(base: number, speech: { at: number; ms: number }[]): string {
  if (!speech.length) return `volume=${base}`;
  const f = (n: number) => n.toFixed(3);
  // A trapezoid per line: 0 well before it, 1 while it speaks. Lines never overlap, so they add.
  const windows = speech.map(({ at, ms }) => {
    const a = at / 1000,
      b = (at + ms) / 1000;
    return `clip(min((t-${f(a - DUCK_DOWN)})/${f(DUCK_DOWN)},(${f(b + DUCK_UP)}-t)/${f(DUCK_UP)}),0,1)`;
  });
  return `volume='${base}*(1-${f(1 - DUCK)}*clip(${windows.join("+")},0,1))':eval=frame`;
}

// ---------------------------------------------------------------------------
// Speaking
// ---------------------------------------------------------------------------

/** macOS's own speech command. */
const SAY = "/usr/bin/say";

/** How to run one line through the engine: the program, its arguments, and what goes to its stdin. */
export interface SpeechCommand {
  bin: string;
  args: string[];
  stdin?: string;
}

/** The engine a voiceover speaks with, named for the log and the cache. */
export type Engine = { kind: "say" } | { kind: "command"; words: string[] };

/**
 * The engine for `vo`: its command when it names one, else macOS `say`. With neither, the error
 * names both, so the fix is one step away.
 */
export function speechEngine(
  vo: Voiceover,
  platform: NodeJS.Platform = process.platform,
  hasSay = existsSync(SAY),
): Engine | { error: string } {
  if (vo.command !== undefined) {
    const words = typeof vo.command === "string" ? splitWords(vo.command) : vo.command;
    if ("error" in words) return words;
    if (!words.length || !words[0])
      return {
        error:
          "voiceover.command is empty. Give the speech program and its arguments, with {out} for the file it writes.",
      };
    return { kind: "command", words: words.map(expandHome) };
  }
  if (platform === "darwin" && hasSay) return { kind: "say" };
  return {
    error:
      "Voiceover is on, but this machine has no speech engine screenplay can use. macOS has `say` built in; anywhere else, set voiceover.command to a local text-to-speech command that writes {out}, " +
      'such as "piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}" or "espeak-ng -w {out}". Or turn voiceover off.',
  };
}

/**
 * The command for one line. Placeholders are filled in word by word after the command is split,
 * so the line is always one argument, or stdin when the command has no `{text}`, and never
 * reaches a shell: quotes, `$(…)`, `;` and backticks in it are only words.
 */
export function speechCommand(
  engine: Engine,
  vo: Voiceover,
  text: string,
  out: string,
): SpeechCommand | { error: string } {
  if (engine.kind === "say") {
    // `-f -` reads the line from stdin, so a line starting with "-" is never taken for a flag.
    return {
      bin: SAY,
      args: [
        "-o",
        out,
        ...(out.endsWith(".wav")
          ? ["--file-format=WAVE", "--data-format=LEI16@48000", "--channels=1"]
          : []),
        ...(vo.voice ? ["-v", vo.voice] : []),
        ...(vo.rate ? ["-r", String(vo.rate)] : []),
        "-f",
        "-",
      ],
      stdin: text,
    };
  }
  const values: Record<string, string | undefined> = {
    out,
    text,
    voice: vo.voice,
    rate: vo.rate === undefined ? undefined : String(vo.rate),
  };
  for (const key of ["voice", "rate"] as const) {
    if (values[key] === undefined && engine.words.some((w) => w.includes(`{${key}}`))) {
      return { error: `voiceover.command uses {${key}}, so set voiceover.${key} too.` };
    }
  }
  const [bin, ...args] = engine.words.map((w) =>
    w.replace(/\{(out|text|voice|rate)\}/g, (_, key: string) => values[key]!),
  );
  const piped = !engine.words.some((w) => w.includes("{text}"));
  return { bin, args, ...(piped ? { stdin: text } : {}) };
}

/** `~/x` in a command is the home folder's x, as a shell would read it. */
const expandHome = (word: string) =>
  word === "~" ? homedir() : word.startsWith("~/") ? join(homedir(), word.slice(2)) : word;

/**
 * A command line split into words the way a POSIX shell splits one, with '…', "…" and \ quoting,
 * and nothing else a shell does: no variables, globs, pipes or command substitution.
 */
export function splitWords(line: string): string[] | { error: string } {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      if (close < 0) return { error: "voiceover.command has a ' with no closing '." };
      word += line.slice(i + 1, close);
      i = close;
      inWord = true;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === "\\" && j + 1 < line.length && '"\\$`'.includes(line[j + 1])) j++;
        word += line[j];
      }
      if (j >= line.length) return { error: 'voiceover.command has a " with no closing ".' };
      i = j;
      inWord = true;
    } else if (c === "\\" && i + 1 < line.length) {
      word += line[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** Bump when the way clips are made changes, so clips made the old way are made again. */
const CLIP_FORMAT = 1;

/** Sanitize a locale tag for use as a subdirectory name under `voiceover/`. */
export function sanitizeLocaleDir(locale: string): string {
  return locale
    .trim()
    .replace(/_/g, "-")
    .replace(/[^A-Za-z0-9.-]+/g, "-");
}

/** Directory holding cached voiceover clips, partitioned under `voiceover/<locale>/` when localized. */
export function voiceoverCacheDir(recordingDir: string, locale?: string): string {
  return locale
    ? join(recordingDir, "voiceover", sanitizeLocaleDir(locale))
    : join(recordingDir, "voiceover");
}

/** The cache name of a line's clip: a hash of everything that changes how it sounds. Volume does not; the mix sets it. */
export function clipKey(
  engine: Engine,
  vo: Pick<VoiceoverConfig, "voice" | "rate">,
  text: string,
  locale?: string,
): string {
  const what = {
    format: CLIP_FORMAT,
    engine: engine.kind,
    command: engine.kind === "command" ? engine.words : null,
    voice: vo.voice ?? null,
    rate: vo.rate ?? null,
    ...(locale ? { locale: sanitizeLocaleDir(locale) } : {}),
    text,
  };
  return createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 32);
}

/** The length of a WAV file's audio, ms, from its header, or undefined for a file that is not one. */
export function wavLength(bytes: Uint8Array): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined;
  let byteRate: number | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === "fmt " && at + 20 <= bytes.length) byteRate = view.getUint32(at + 16, true);
    // ffmpeg writing to a pipe leaves the size unknown; a file it can seek in gets the real one.
    if (tag(at) === "data")
      return byteRate ? (Math.min(size, bytes.length - at - 8) / byteRate) * 1000 : undefined;
    at += 8 + size + (size % 2);
  }
  return undefined;
}

/** Reproduce narration pauses for inspection without launching a speech engine. */
export function cachedSpeech(
  manifests: { events: RecordedEvent[] }[],
  cfg: ScenarioConfig,
  dir: string,
  locale?: string,
): VoiceClips | null {
  const vo = resolveVoiceover(cfg.voiceover);
  if (!vo) return null;
  const engine = speechEngine(vo);
  if ("error" in engine) return null;
  const cacheDir = voiceoverCacheDir(dir, locale);
  const clips = new Map<string, VoiceClip>();
  for (const text of linesToSpeak(manifests, cfg)) {
    const file = join(cacheDir, clipKey(engine, vo, text, locale) + ".wav");
    const ms = existsSync(file) ? wavLength(readFileSync(file)) : undefined;
    if (ms === undefined) return null;
    clips.set(text, { file, ms });
  }
  return clips;
}

/** Most of a speech command's stderr an error keeps. */
const STDERR_TAIL = 2000;

/** Run one speech command to its end, failing with what it said on stderr. */
const runSpeech = (
  cmd: SpeechCommand,
  what: string,
  dir: string,
): Effect.Effect<void, RenderError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(cmd.bin, cmd.args, {
          stdin:
            cmd.stdin === undefined ? "ignore" : Stream.make(new TextEncoder().encode(cmd.stdin)),
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "3 seconds",
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new RenderError({
              message: `Could not start ${what} (${cmd.bin}): ${cause.message}`,
              recording: dir,
              cause,
            }),
        ),
      );
    const stderr = yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, s) => (acc + s).slice(-STDERR_TAIL),
      ),
      Effect.forkScoped,
    );
    const code = yield* handle.exitCode.pipe(
      Effect.mapError(
        (cause) =>
          new RenderError({ message: `${what} stopped: ${cause.message}`, recording: dir, cause }),
      ),
    );
    // The exit code is the verdict; stderr only explains it, so a broken pipe there leaves it empty.
    const said = yield* Fiber.join(stderr).pipe(
      Effect.catchIf(isPlatformError, () => Effect.succeed("")),
    );
    if (code !== 0)
      return yield* new RenderError({
        message: `${what} exited with ${code}${said.trim() ? `: ${said.trim()}` : ""}`,
        recording: dir,
      });
  }).pipe(Effect.scoped);

/** How long one line may take to speak before the render gives up on the engine. */
const LINE_TIMEOUT = "2 minutes";

/**
 * Every line spoken, from the cache in `cacheDir` where it is there already. A clip is the
 * engine's file converted to 48 kHz mono WAV, so any engine's output mixes alike and its length
 * reads from its header.
 */
export const speakLines = Effect.fn("voiceover.speakLines")(function* (
  texts: ReadonlyArray<string>,
  vo: Voiceover,
  cacheDir: string,
  log: (m: string) => void,
  locale?: string,
): Effect.fn.Return<
  VoiceClips,
  RenderError | FfmpegError,
  Ffmpeg | ChildProcessSpawner.ChildProcessSpawner
> {
  const clips = new Map<string, VoiceClip>();
  if (!texts.length) return clips;
  const engine = speechEngine(vo);
  if ("error" in engine)
    return yield* new RenderError({ message: engine.error, recording: cacheDir });
  const what = engine.kind === "say" ? "say" : `voiceover.command ${engine.words[0]}`;
  const ffmpeg = yield* Ffmpeg;
  mkdirSync(cacheDir, { recursive: true });
  let made = 0;
  yield* Effect.forEach(
    texts,
    (text) =>
      Effect.gen(function* () {
        const key = clipKey(engine, vo, text, locale);
        const file = join(cacheDir, `${key}.wav`);
        const cached = existsSync(file) ? wavLength(readFileSync(file)) : undefined;
        if (cached !== undefined) {
          clips.set(text, { file, ms: cached });
          return;
        }
        const raw = join(cacheDir, `${key}.${engine.kind === "say" ? "aiff" : "out.wav"}`);
        const part = join(cacheDir, `${key}.part.wav`);
        const speak = (out: string) => {
          const cmd = speechCommand(engine, vo, text, out);
          if ("error" in cmd)
            return Effect.fail(new RenderError({ message: cmd.error, recording: cacheDir }));
          rmSync(out, { force: true });
          return runSpeech(cmd, what, cacheDir).pipe(
            Effect.timeoutOrElse({
              duration: LINE_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new RenderError({
                    message: `${what} took over ${LINE_TIMEOUT} to speak ${JSON.stringify(text.slice(0, 60))}, so the render stopped waiting.`,
                    recording: cacheDir,
                  }),
                ),
            }),
          );
        };
        // Older versions of say may reject the WAVE output flags. Retry those with AIFF.
        const direct =
          engine.kind === "say" &&
          (yield* speak(part).pipe(
            Effect.as(true),
            Effect.catchIf(
              (e) => e.message.startsWith("say exited"),
              () => Effect.succeed(false),
            ),
          ));
        if (!direct) {
          yield* speak(raw);
          if (!existsSync(raw) || statSync(raw).size === 0) {
            return yield* new RenderError({
              message: `${what} finished without writing ${raw}. Its command must write the line's audio to {out}.`,
              recording: cacheDir,
            });
          }
          yield* ffmpeg.run([
            "-i",
            raw,
            "-ac",
            "1",
            "-ar",
            "48000",
            "-c:a",
            "pcm_s16le",
            "-f",
            "wav",
            part,
          ]);
          rmSync(raw, { force: true });
        }
        const ms = existsSync(part) ? wavLength(readFileSync(part)) : undefined;
        if (ms === undefined)
          return yield* new RenderError({
            message: direct
              ? `say did not write a readable WAV: ${part}`
              : `${what} wrote audio ffmpeg could not turn into a WAV: ${raw}`,
            recording: cacheDir,
          });
        renameSync(part, file);
        made++;
        clips.set(text, { file, ms });
      }).pipe(
        Effect.mapError((e) =>
          e._tag === "RenderError"
            ? e
            : new RenderError({
                message: `The voiceover could not convert a line: ${messageOf(e)}`,
                recording: cacheDir,
                cause: e,
              }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
  const voice = [vo.voice && `voice ${vo.voice}`, vo.rate && `${vo.rate} wpm`]
    .filter(Boolean)
    .join(", ");
  log(
    `Voiceover: ${texts.length} line${texts.length > 1 ? "s" : ""} with ${what}${voice ? ` (${voice})` : ""}, ${made} spoken now and ${texts.length - made} from the cache in ${cacheDir}`,
  );
  return clips;
});
