import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { planChapters, type ChapteredTake } from "../src/compositor/chapters.js";
import { holdStill, outToSource, sourceToOut, type KeptRange } from "../src/compositor/plan.js";
import { planRender } from "../src/compositor/render.js";
import { captionCues } from "../src/compositor/subtitles.js";
import {
  clipKey,
  duckedVolume,
  SPEECH_GAP,
  speechCommand,
  speechEngine,
  splitWords,
  wavLength,
  type Engine,
  type VoiceClips,
  type Voiceover,
} from "../src/compositor/voiceover.js";
import { resolveConfig, resolveVoiceover } from "../src/config.js";
import { decodeManifestSync } from "../src/schema/manifest.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import type { RecordedEvent, RecordingManifest, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

/** Output at 10 fps without motion blur, so frame times are easy to read. */
const look = (config: UserScenarioConfig = {}) =>
  resolveConfig(
    {
      output: { fps: 10, width: 640, height: 360, motionBlur: { enabled: false } },
      voiceover: true,
    },
    config,
  );
const clips = (lengths: Record<string, number>): VoiceClips =>
  new Map(Object.entries(lengths).map(([text, ms]) => [text, { file: `/clips/${text}.wav`, ms }]));
const frameAt = (plan: ReturnType<typeof planRender>, ms: number) =>
  plan.instructions[Math.round(ms / 100)];
const mouse = (t: number, x: number, y = x): RecordedEvent => ({ type: "mouse", t, x, y });
const caption = (t: number, text: string, hold?: number): RecordedEvent => ({
  type: "caption",
  t,
  text,
  ...(hold ? { hold } : {}),
});
const speechOf = (plan: ReturnType<typeof planRender>) =>
  plan.sounds.filter((s) => s.speech).map((s) => ({ at: s.at, ms: s.speech }));

describe("a voiceover plans", () => {
  test("a line longer than its caption holds the video before the next action, and the caption until the line ends", () => {
    const m = manifest(
      [mouse(0, 100), caption(500, "Short", 1000), mouse(1500, 300), mouse(2000, 400)],
      { duration: 6000 },
    );
    const plan = planRender(m, look(), null, clips({ Short: 3000 }));
    // The line ends at 3500, and the cursor moves at 1500: the video waits there 2000 ms, and the gap.
    assert.equal(plan.outDuration, 6000 + 2000 + SPEECH_GAP);
    assert.deepEqual(speechOf(plan), [{ at: 500, ms: 3000 }]);
    assert.equal(frameAt(plan, 3400).caption?.text, "Short");
    assert.equal(frameAt(plan, 3400).caption?.alpha, 1);
    assert.equal(frameAt(plan, 3800).caption, null);
    // Held on the frame where the cursor was about to move, with the cursor still.
    const held = plan.instructions.slice(15, 38);
    assert.ok(held.every((f) => f.file === held[0].file && f.cursor?.x === held[0].cursor?.x));
    assert.notEqual(frameAt(plan, 3800).file, held[0].file);
  });

  test("subtitles follow the voiced video: a held caption's cue lasts as long as its line", () => {
    const m = manifest([mouse(0, 100), caption(500, "Short", 1000), mouse(1500, 300)], {
      duration: 6000,
    });
    const cues = captionCues(planRender(m, look(), null, clips({ Short: 3000 })).instructions, 10);
    assert.equal(cues.length, 1);
    // Its first frame fades in from nothing, so the cue starts a frame later.
    assert.equal(cues[0].start, 600);
    assert.ok(cues[0].end >= 3500, `the cue ends at ${cues[0].end}`);
  });

  test("a line that fits before the next action holds nothing", () => {
    const m = manifest([mouse(0, 100), caption(500, "Fits"), mouse(3000, 300)], { duration: 4000 });
    const plan = planRender(m, look(), null, clips({ Fits: 1000 }));
    assert.equal(plan.outDuration, 4000);
    assert.deepEqual(speechOf(plan), [{ at: 500, ms: 1000 }]);
  });

  test("back-to-back lines never overlap: the next one waits for the last to finish", () => {
    const m = manifest([caption(500, "one"), caption(1000, "two")], { duration: 4000 });
    const plan = planRender(m, look(), null, clips({ one: 2000, two: 1000 }));
    const [a, b] = speechOf(plan);
    assert.deepEqual([a.at, b.at], [500, 500 + 2000 + SPEECH_GAP]);
    assert.equal(plan.outDuration, 4000 + b.at - 1000);
    assert.equal(frameAt(plan, 2400).caption?.text, "one");
    assert.equal(frameAt(plan, 2800).caption?.text, "two");
  });

  test("a line at the very end holds the last frame until it is done", () => {
    const m = manifest([caption(3500, "Bye")], { duration: 4000 });
    const plan = planRender(m, look(), null, clips({ Bye: 2000 }));
    assert.equal(plan.outDuration, 3500 + 2000 + SPEECH_GAP);
    const last = m.frames.at(-1)!.file;
    assert.ok(plan.instructions.slice(40).every((f) => f.file === last));
    assert.equal(frameAt(plan, 5400).caption?.text, "Bye");
  });

  test("with an outro card, the card waits for the last line too", () => {
    const m = manifest([caption(3500, "Bye")], { duration: 4000 });
    const plan = planRender(
      m,
      look({ cards: { outro: { title: "Thanks", duration: 1000 } } }),
      null,
      clips({ Bye: 2000 }),
    );
    assert.equal(plan.outDuration, 3500 + 2000 + SPEECH_GAP + 1000);
    assert.equal(frameAt(plan, 5600).card, null);
  });

  test("each chapter holds on its own clock, and its lines move with it", () => {
    const a = manifest([mouse(0, 100), caption(1500, "First")], { duration: 2000 });
    const b = manifest([mouse(0, 100), caption(500, "Second")], { duration: 2000 });
    const voice = clips({ First: 1000, Second: 500 });
    const plan = planChapters(
      take([
        { name: "A", manifest: a },
        { name: "B", manifest: b },
      ]),
      look(),
      (m, c, unedited) => planRender(m, c, null, voice, unedited),
    );
    // Chapter A runs to 2750 (1500 + 1000 + the gap), so 28 frames at 10 fps.
    assert.deepEqual(
      plan.chapterStarts.map((c) => c.at),
      [0, 2800],
    );
    assert.deepEqual(speechOf(plan), [
      { at: 1500, ms: 1000 },
      { at: 3300, ms: 500 },
    ]);
    assert.equal(plan.outDuration, 4800);
  });

  test("with captions: false only s.say() lines are spoken, and a caption keeps its own time", () => {
    const m = manifest([caption(500, "Shown"), { type: "say", t: 600, text: "Spoken" }], {
      duration: 4000,
    });
    const plan = planRender(
      m,
      look({ voiceover: { captions: false } }),
      null,
      clips({ Spoken: 2000 }),
    );
    assert.deepEqual(
      plan.sounds.map((s) => s.file),
      ["/clips/Spoken.wav"],
    );
    assert.equal(plan.outDuration, 4000);
    assert.equal(frameAt(plan, 2200).caption?.text, "Shown");
    assert.equal(frameAt(plan, 2700).caption, null);
  });

  test("an s.say() line does not take the caption on screen down", () => {
    const m = manifest([caption(500, "Shown"), { type: "say", t: 700, text: "Aside" }], {
      duration: 4000,
    });
    const plan = planRender(m, look(), null, clips({ Shown: 500, Aside: 500 }));
    assert.equal(frameAt(plan, 2000).caption?.text, "Shown");
    // The aside waits for the caption's line: 500 + 500 + the gap.
    assert.deepEqual(
      speechOf(plan).map((s) => s.at),
      [500, 1250],
    );
  });

  test("a hold for speech starts where a cut lands, not inside what was cut", () => {
    const m = manifest(
      [
        mouse(0, 100),
        caption(200, "Over the cut"),
        { type: "idle", t: 400, end: 3400, reason: "wait", edit: "trim" },
        mouse(3400, 500),
      ],
      { duration: 5000 },
    );
    const plan = planRender(m, look(), null, clips({ "Over the cut": 2000 }));
    // The wait keeps 600 ms, so the cursor moves at 1000 of the video; the line needs until 2450.
    assert.equal(plan.outDuration, 5000 - 2400 + 1450);
  });

  test("a hold never freezes the camera mid-move: it comes before the zoom, and the line with it", () => {
    // The automatic zoom into the click moves from 200 ms to 900, and the cursor sets off at 520.
    const click: RecordedEvent[] = [
      { type: "mousedown", t: 800, x: 400, y: 400, button: "left" },
      { type: "mouseup", t: 900, x: 400, y: 400, button: "left" },
    ];
    const m = manifest([mouse(0, 100), caption(500, "Zoom in"), mouse(520, 300), ...click], {
      duration: 3000,
    });
    const plan = planRender(
      m,
      look({ zoom: { auto: true, autoScale: 1.6 } }),
      null,
      clips({ "Zoom in": 1000 }),
    );
    assert.deepEqual(speechOf(plan), [{ at: 200, ms: 1000 }]);
    assert.equal(plan.outDuration, 3000 + 1000 + SPEECH_GAP - 320);
    const held = plan.instructions.slice(2, 11);
    assert.ok(held.every((f) => f.cam.scale === 1 && f.file === held[0].file));
    // Runs of one frame are holds; none of them is partway into the zoom.
    for (let i = 2; i < plan.instructions.length; i++) {
      const [a, b, c] = plan.instructions.slice(i - 2, i + 1);
      if (a.file === b.file && b.file === c.file && a.cam.scale === c.cam.scale)
        assert.ok(
          a.cam.scale < 1.001 || a.cam.scale > 1.599,
          `frame ${i} holds at scale ${a.cam.scale}`,
        );
    }
  });

  test("a line after a zoom out keeps its place: only the move itself is kept from a hold", () => {
    const m = manifest(
      [
        mouse(0, 100),
        {
          type: "zoom",
          t: 200,
          target: { cx: 960, cy: 540, scale: 2 },
          duration: 700,
          easing: "smooth",
          source: "manual",
        },
        { type: "zoomOut", t: 1000, duration: 700, easing: "smooth", source: "manual" },
        caption(1700, "After"),
        mouse(1750, 300),
      ],
      { duration: 3000 },
    );
    const plan = planRender(m, look(), null, clips({ After: 1000 }));
    assert.deepEqual(speechOf(plan), [{ at: 1700, ms: 1000 }]);
    assert.equal(plan.outDuration, 3000 + 1700 + 1000 + SPEECH_GAP - 1750);
  });

  test("off, or with no clips, the plan is exactly the plan without a voiceover", () => {
    const events = [
      mouse(0, 100),
      caption(500, "Short", 1000),
      mouse(1500, 300),
      { type: "say", t: 2000, text: "Aside" } as RecordedEvent,
      { type: "sound", t: 2500, file: "ding.wav" } as RecordedEvent,
    ];
    const m = manifest(events, { duration: 4000 });
    const off = look({ voiceover: false });
    const voice = clips({ Short: 3000, Aside: 1000 });
    assert.deepEqual(planRender(m, off, null, voice), planRender(m, off));
    assert.deepEqual(planRender(m, look()), planRender(m, off));
    assert.notDeepEqual(planRender(m, look(), null, voice), planRender(m, off));
  });

  test("a line the clips lack is a bug the plan names", () => {
    const m = manifest([caption(500, "Missing")], { duration: 2000 });
    assert.throws(() => planRender(m, look(), null, clips({})), /no clip for "Missing"/);
  });
});

/** A take of these chapters, as the render reads one. */
const take = (chapters: { name: string; manifest: RecordingManifest }[]): ChapteredTake => ({
  dir: "/tmp/take",
  takePath: "/tmp/take/take.json",
  take: {
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    config: resolveConfig(),
    chapters: chapters.map((c, i) => ({
      name: c.name,
      dir: `chapters/0${i + 1}`,
      setup: i > 0,
      status: "recorded" as const,
    })),
  },
  chapters: chapters.map((c, i) => ({
    index: i + 1,
    name: c.name,
    rel: `chapters/0${i + 1}`,
    manifest: c.manifest,
    layout: null,
  })),
  manifest: chapters[0].manifest,
  dropped: false,
  left: [],
});

describe("holding the video still", () => {
  const ranges: KeptRange[] = [
    { srcStart: 0, srcEnd: 1000, outStart: 0, rate: 1 },
    // A 2x time-lapse after a cut.
    { srcStart: 2000, srcEnd: 4000, outStart: 1000, rate: 2 },
  ];
  const { ranges: held, added } = holdStill(ranges, [
    { at: 500, ms: 300 },
    { at: 1000, ms: 200 },
    { at: 2000, ms: 100 },
  ]);

  test("splits a range where a hold falls, and puts one at a cut and one at the end", () => {
    assert.equal(added, 600);
    assert.deepEqual(held, [
      { srcStart: 0, srcEnd: 500, outStart: 0, rate: 1 },
      { srcStart: 500, srcEnd: 500, outStart: 500, rate: 0, still: 300 },
      { srcStart: 500, srcEnd: 1000, outStart: 800, rate: 1 },
      { srcStart: 2000, srcEnd: 2000, outStart: 1300, rate: 0, still: 200 },
      { srcStart: 2000, srcEnd: 4000, outStart: 1500, rate: 2 },
      { srcStart: 4000, srcEnd: 4000, outStart: 2500, rate: 0, still: 100 },
    ]);
  });

  test("shows the held frame through the hold, and plays what happens there once it ends", () => {
    assert.equal(outToSource(held, 650), 500);
    assert.equal(outToSource(held, 2550), 4000);
    assert.equal(sourceToOut(held, 500), 800);
    assert.equal(sourceToOut(held, 2000), 1500);
    assert.equal(sourceToOut(held, 3000), 2000);
  });

  test("with no holds, is the timeline as it was", () => {
    assert.equal(holdStill(ranges, []).ranges, ranges);
  });
});

describe("the voiceover config", () => {
  test("is off by default, and on with true or an object", () => {
    assert.equal(resolveConfig().voiceover, false);
    assert.equal(resolveVoiceover(false), null);
    assert.deepEqual(resolveVoiceover(true), { volume: 1, captions: true });
    assert.deepEqual(resolveVoiceover({ voice: "Ava", volume: 0.8 }), {
      volume: 0.8,
      captions: true,
      voice: "Ava",
    });
  });

  test("true over a saved voice keeps the voice; false turns it off", () => {
    assert.deepEqual(
      resolveConfig({ voiceover: { voice: "Ava" } }, { voiceover: true }).voiceover,
      { voice: "Ava" },
    );
    assert.deepEqual(
      resolveConfig({ voiceover: { voice: "Ava" } }, { voiceover: { rate: 190 } }).voiceover,
      { voice: "Ava", rate: 190 },
    );
    assert.equal(
      resolveConfig({ voiceover: { voice: "Ava" } }, { voiceover: false }).voiceover,
      false,
    );
  });

  test("errors name the key", () => {
    assert.throws(
      () => decodeUserConfigSync({ voiceover: { command: "piper --model en.onnx" } }, "--config"),
      /voiceover\.command must be a command that writes its audio to \{out\}/,
    );
    assert.throws(
      () => decodeUserConfigSync({ voiceover: { rate: 5000 } }, "--config"),
      /voiceover\.rate/,
    );
    assert.throws(
      () => decodeUserConfigSync({ voiceover: { volume: -1 } }, "--config"),
      /voiceover\.volume/,
    );
    assert.throws(() => decodeUserConfigSync({ voiceover: "yes" }, "--config"), /voiceover/);
    assert.deepEqual(
      decodeUserConfigSync({ voiceover: { command: ["piper", "--output_file", "{out}"] } })
        .voiceover,
      { command: ["piper", "--output_file", "{out}"] },
    );
  });

  test("a recorded s.say() line decodes", () => {
    const m = decodeManifestSync(
      JSON.parse(JSON.stringify(manifest([{ type: "say", t: 100, text: "Hi" }]))),
    );
    assert.deepEqual(m.events[1], { type: "say", t: 100, text: "Hi" });
  });
});

describe("a speech command", () => {
  const vo = (v: Partial<Voiceover> = {}): Voiceover => ({ volume: 1, captions: true, ...v });
  const tricky = `It's "quoted" $(rm -rf ~) \`id\`; echo {out} && say -v Bad`;
  const piper: Engine = {
    kind: "command",
    words: ["piper", "--model", "/m.onnx", "--output_file", "{out}"],
  };

  test("without {text}, gets the line on stdin and nothing of it in its arguments", () => {
    assert.deepEqual(speechCommand(piper, vo(), tricky, "/c/a.wav"), {
      bin: "piper",
      args: ["--model", "/m.onnx", "--output_file", "/c/a.wav"],
      stdin: tricky,
    });
  });

  test("with {text}, gets the line as one argument, never read again for placeholders", () => {
    const espeak: Engine = {
      kind: "command",
      words: ["espeak-ng", "-v", "{voice}", "-w", "{out}", "--", "{text}"],
    };
    assert.deepEqual(speechCommand(espeak, vo({ voice: "en-us" }), tricky, "/c/a.wav"), {
      bin: "espeak-ng",
      args: ["-v", "en-us", "-w", "/c/a.wav", "--", tricky],
    });
  });

  test("that uses {voice} or {rate} needs it set", () => {
    const cmd: Engine = { kind: "command", words: ["tts", "--rate", "{rate}", "{out}"] };
    assert.deepEqual(speechCommand(cmd, vo(), "x", "/o.wav"), {
      error: "voiceover.command uses {rate}, so set voiceover.rate too.",
    });
    assert.deepEqual(speechCommand(cmd, vo({ rate: 180 }), "x", "/o.wav"), {
      bin: "tts",
      args: ["--rate", "180", "/o.wav"],
      stdin: "x",
    });
  });

  test("for say reads the line from stdin, so a line starting with - is not a flag", () => {
    assert.deepEqual(
      speechCommand(
        { kind: "say" },
        vo({ voice: "Samantha", rate: 190 }),
        "-v is a flag",
        "/c/a.aiff",
      ),
      {
        bin: "/usr/bin/say",
        args: ["-o", "/c/a.aiff", "-v", "Samantha", "-r", "190", "-f", "-"],
        stdin: "-v is a flag",
      },
    );
  });

  test("written as one string splits as a shell splits it, and runs without one", () => {
    assert.deepEqual(
      splitWords(`piper --model '/my voices/en.onnx' --say "a \\"b\\" $c" plain\\ word {out}`),
      ["piper", "--model", "/my voices/en.onnx", "--say", 'a "b" $c', "plain word", "{out}"],
    );
    assert.deepEqual(splitWords(`piper 'open`), {
      error: "voiceover.command has a ' with no closing '.",
    });
    const engine = speechEngine(
      vo({ command: "piper --model ~/voices/en.onnx --output_file {out}" }),
      "linux",
      false,
    );
    assert.deepEqual(engine, {
      kind: "command",
      words: ["piper", "--model", join(homedir(), "voices/en.onnx"), "--output_file", "{out}"],
    });
  });

  test("on a machine without say and with no command, the error names both", () => {
    const none = speechEngine(vo(), "linux", false);
    assert.ok("error" in none);
    assert.match(none.error, /`say`/);
    assert.match(none.error, /voiceover\.command/);
    assert.deepEqual(speechEngine(vo(), "darwin", true), { kind: "say" });
  });
});

describe("a clip", () => {
  const say: Engine = { kind: "say" };
  test("is cached by what changes its sound, and not by its volume", () => {
    const base = clipKey(say, {}, "Hello");
    assert.match(base, /^[0-9a-f]{32}$/);
    assert.equal(clipKey(say, {}, "Hello"), base);
    assert.notEqual(clipKey(say, {}, "Hello!"), base);
    assert.notEqual(clipKey(say, { voice: "Ava" }, "Hello"), base);
    assert.notEqual(clipKey(say, { rate: 200 }, "Hello"), base);
    assert.notEqual(clipKey({ kind: "command", words: ["piper", "{out}"] }, {}, "Hello"), base);
    assert.notEqual(
      clipKey({ kind: "command", words: ["piper", "{out}"] }, {}, "Hello"),
      clipKey({ kind: "command", words: ["piper", "-q", "{out}"] }, {}, "Hello"),
    );
    const loud: Voiceover = { volume: 2, captions: false };
    assert.equal(clipKey(say, loud, "Hello"), base);
  });

  test("has the length its WAV header gives", () => {
    const wav = Buffer.alloc(44 + 3200);
    wav.write("RIFF", 0);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt32LE(32000, 28);
    wav.write("data", 36);
    wav.writeUInt32LE(3200, 40);
    assert.equal(wavLength(wav), 100);
    assert.equal(wavLength(Buffer.from("not a wav")), undefined);
  });
});

describe("the music under a voiceover", () => {
  test("stays as it is without speech", () => {
    assert.equal(duckedVolume(0.35, []), "volume=0.35");
  });

  test("ducks to 0.3 of itself under each line, ramping down before it and up after", () => {
    const filter = duckedVolume(0.35, [{ at: 1000, ms: 2000 }]);
    assert.equal(
      filter,
      "volume='0.35*(1-0.700*clip(clip(min((t-0.850)/0.150,(3.400-t)/0.400),0,1),0,1))':eval=frame",
    );
  });
});
