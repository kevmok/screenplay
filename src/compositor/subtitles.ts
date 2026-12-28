/**
 * Subtitle files of a take's captions: WebVTT or SRT, on the clock of the video they go with.
 * The cues are read off the planned frames, so each starts on the first frame the caption shows
 * and ends on the first frame it has gone, after idle trim, time-lapses, cuts and title cards,
 * exactly as the video plays them. Nothing is drawn to make one.
 */
import { extname } from "node:path";
import type { FrameInstruction } from "./draw.js";
import { isolateBidi } from "../i18n/subtitles-i18n.js";
import type { TextDirection } from "../schema/config.js";

export type SubtitleFormat = "vtt" | "srt";

export const SUBTITLE_FORMATS: ReadonlyArray<SubtitleFormat> = ["vtt", "srt"];

/** The subtitle format an output file's extension names, if it names one. */
export const subtitleFormatOfFile = (file: string): SubtitleFormat | undefined => {
  const ext = extname(file).slice(1).toLowerCase();
  return ext === "vtt" || ext === "srt" ? ext : undefined;
};

/** A caption on screen, in ms of the output video. */
export interface Cue {
  start: number;
  end: number;
  text: string;
}

/**
 * Whether a frame shows its caption. A caption at alpha 0 is the first frame of its fade in and
 * shows nothing; a title card at full opacity hides everything under it, the caption too.
 */
const showsCaption = (
  f: Pick<FrameInstruction, "caption" | "card">,
): f is { caption: { text: string; alpha: number } } =>
  !!f.caption && f.caption.alpha > 0 && !(f.card && f.card.alpha >= 0.999);

/**
 * The captions as cues, from the planned frames: a run of frames showing the same text is one
 * cue, from its first frame to the frame after its last. A caption the next one replaces ends
 * where the next begins, as it does on screen, so cues never overlap.
 */
export function captionCues(
  frames: ReadonlyArray<Pick<FrameInstruction, "caption" | "card">>,
  fps: number,
): Cue[] {
  const at = (i: number) => Math.round((i * 1000) / fps);
  const cues: Cue[] = [];
  let open: { text: string; from: number } | undefined;
  frames.forEach((f, i) => {
    const text = showsCaption(f) ? f.caption.text : undefined;
    if (open && open.text === text) return;
    if (open) cues.push({ start: at(open.from), end: at(i), text: open.text });
    open = text === undefined ? undefined : { text, from: i };
  });
  if (open) cues.push({ start: at(open.from), end: at(frames.length), text: open.text });
  return cues;
}

/** `hh:mm:ss.mmm`, or with SRT's comma. */
const timestamp = (ms: number, sep: "." | ",") => {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const h = Math.floor(ms / 3_600_000),
    m = Math.floor(ms / 60_000) % 60,
    s = Math.floor(ms / 1000) % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(ms % 1000, 3)}`;
};

/** A cue's lines. A blank line ends a cue in both formats, so blank lines inside a caption are dropped. */
const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");

/** WebVTT text: `&`, `<` and `>` are markup there, so they are escaped, which also keeps `-->` out of a cue. */
const escapeVtt = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface FormatSubtitlesOptions {
  locale?: string;
  dir?: TextDirection;
}

export function formatSubtitles(
  cues: ReadonlyArray<Cue>,
  format: SubtitleFormat,
  options?: FormatSubtitlesOptions,
): string {
  const formatLine = (text: string) => isolateBidi(lines(text), options?.locale, options?.dir);
  if (format === "vtt") {
    const header = options?.locale ? `WEBVTT\nLanguage: ${options.locale}` : "WEBVTT";
    const body = cues.map(
      (c, i) =>
        `${i + 1}\n${timestamp(c.start, ".")} --> ${timestamp(c.end, ".")}\n${escapeVtt(formatLine(c.text))}`,
    );
    return [header, ...body].join("\n\n") + "\n";
  }
  return (
    cues
      .map(
        (c, i) =>
          `${i + 1}\n${timestamp(c.start, ",")} --> ${timestamp(c.end, ",")}\n${formatLine(c.text)}`,
      )
      .join("\n\n") + "\n"
  );
}

/** The sidecar subtitle file next to a video: `demo.mp4` -> `demo.vtt`, or `demo.<locale>.vtt` when localized. */
export const sidecarFile = (video: string, format: SubtitleFormat, locale?: string) => {
  const stem = video.replace(/\.[^./\\]+$/, "");
  return locale ? `${stem}.${locale}.${format}` : `${stem}.${format}`;
};

/** `output.subtitles` as a list of formats. */
export const subtitleFormats = (
  setting: SubtitleFormat | ReadonlyArray<SubtitleFormat> | undefined,
): SubtitleFormat[] =>
  setting === undefined ? [] : [...new Set(typeof setting === "string" ? [setting] : setting)];
