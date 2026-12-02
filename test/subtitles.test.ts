import { assert, describe, it } from "vitest";
import {
  captionCues,
  formatSubtitles,
  sidecarFile,
  subtitleFormatOfFile,
  subtitleFormats,
} from "../src/compositor/subtitles.js";
import { planRender } from "../src/compositor/render.js";
import { manifest } from "./helpers.js";

const cap = (text: string, alpha: number) => ({ caption: { text, alpha }, card: null });
const none = { caption: null, card: null };

describe("subtitles", () => {
  it("makes a cue of each run of frames that shows a caption, ending on the first frame without it", () => {
    // At 10 fps: frame 1 is the caption's first, at alpha 0, and shows nothing.
    const frames = [
      none,
      cap("One", 0),
      cap("One", 0.5),
      cap("One", 1),
      cap("Two", 0),
      cap("Two", 1),
      cap("Two", 0.2),
      none,
    ];
    assert.deepStrictEqual(captionCues(frames, 10), [
      { start: 200, end: 400, text: "One" },
      { start: 500, end: 700, text: "Two" },
    ]);
  });

  it("leaves out a caption under a title card that hides everything, and ends a cue at the end of the video", () => {
    const card = (alpha: number) => ({ title: "T", alpha });
    const frames = [
      { caption: { text: "A", alpha: 1 }, card: card(1) },
      { caption: { text: "A", alpha: 1 }, card: card(0.5) },
      cap("A", 1),
    ];
    assert.deepStrictEqual(captionCues(frames, 20), [{ start: 50, end: 150, text: "A" }]);
  });

  it("writes WebVTT with its markup escaped, and SRT with commas in its times", () => {
    const cues = [{ start: 1500, end: 3_725_042, text: "Fast <and> safe & sound\n\nsecond line" }];
    assert.strictEqual(
      formatSubtitles(cues, "vtt"),
      "WEBVTT\n\n1\n00:00:01.500 --> 01:02:05.042\nFast &lt;and&gt; safe &amp; sound\nsecond line\n",
    );
    assert.strictEqual(
      formatSubtitles(cues, "srt"),
      "1\n00:00:01,500 --> 01:02:05,042\nFast <and> safe & sound\nsecond line\n",
    );
  });

  it("names its files from the extension and the video", () => {
    assert.strictEqual(subtitleFormatOfFile("a/Captions.VTT"), "vtt");
    assert.strictEqual(subtitleFormatOfFile("x.srt"), "srt");
    assert.strictEqual(subtitleFormatOfFile("x.mp4"), undefined);
    assert.strictEqual(sidecarFile("/t/demo.final.mp4", "srt"), "/t/demo.final.srt");
    assert.deepStrictEqual(subtitleFormats(["vtt", "srt", "vtt"]), ["vtt", "srt"]);
    assert.deepStrictEqual(subtitleFormats("srt"), ["srt"]);
    assert.deepStrictEqual(subtitleFormats(undefined), []);
  });

  it("times cues on the video's clock: after an intro card, with the caption's fades", () => {
    const m = manifest([{ type: "caption", t: 1000, text: "Hello", hold: 2000 }], {
      duration: 5000,
      config: {
        output: { width: 320, height: 180, fps: 50 },
        idleTrim: { enabled: false },
        cards: { intro: { title: "Hi", duration: 1000 } },
      },
    });
    const plan = planRender(m, m.config);
    // Up 1 s into the body, after the 1 s card; gone once its 240 ms fade out ends, 2 s later.
    assert.deepStrictEqual(captionCues(plan.instructions, 50), [
      { start: 2020, end: 4240, text: "Hello" },
    ]);
  });
});
