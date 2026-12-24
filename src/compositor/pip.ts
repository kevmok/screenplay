import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import type { ResolvedPip } from "../config.js";
import { RenderError } from "../errors.js";
import { Ffmpeg } from "../ffmpeg.js";
import type { ScenarioConfig } from "../types.js";
import type { CompositorSetup, FrameInstruction } from "./draw.js";
import { isImage } from "./outputs.js";

export function pipLayout(
  pip: ResolvedPip,
  width: number,
  height: number,
  uiBase: number,
): NonNullable<CompositorSetup["pip"]> {
  const side = Math.min(width, height);
  const size = Math.max(1, Math.min(Math.round(pip.size * uiBase), Math.floor(side * 0.45)));
  const margin = Math.min(Math.round(pip.margin * uiBase), Math.floor((side - size) / 2));
  return {
    x: pip.position.endsWith("left") ? margin : width - size - margin,
    y: pip.position.startsWith("top") ? margin : height - size - margin,
    size,
    shape: pip.shape,
    border: Math.min(pip.border * uiBase, size / 2),
    borderColor: pip.borderColor,
    shadow: pip.shadow,
  };
}

/** A clip named at render time can live beside the recording or in the working directory. */
export function pipPath(path: string, dir: string): string {
  const local = resolve(dir, path);
  return existsSync(local) || !existsSync(path) ? local : resolve(path);
}

/**
 * Sample the final output clock once, after chapter transitions, cuts and holds have been planned.
 * The clip keeps playing behind cards. Its last file ends the overlay, even on a still page.
 */
export const preparePip = Effect.fnUntraced(function* (opts: {
  pip: ResolvedPip;
  size: number;
  output: ScenarioConfig["output"];
  duration: number;
  instructions: FrameInstruction[];
  dir: string;
  segDir: string;
}) {
  const { pip, size, output, instructions, dir, segDir } = opts;
  const file = pipPath(pip.path, dir);
  if (!existsSync(file))
    return yield* new RenderError({
      message: `Picture-in-picture video not found: ${file}`,
      recording: dir,
    });
  const frames = join(segDir, "pip-frames");
  yield* Effect.acquireRelease(
    Effect.sync(() => mkdirSync(frames, { recursive: true })),
    () => Effect.sync(() => rmSync(frames, { recursive: true, force: true })),
  );

  // ffmpeg lists the input streams during extraction, including audio we don't map to PNG.
  // Read that header here so the render needs neither a second process nor ffprobe.
  const listen = pip.volume > 0 && !isImage(output.format);
  let hasAudio = false;
  const fps = String(output.fps);
  yield* (yield* Ffmpeg).run(
    [
      ...(listen ? ["-loglevel", "info", "-nostats"] : []),
      "-ss",
      String(pip.startAt),
      "-i",
      file,
      "-t",
      String(opts.duration / 1000),
      "-map",
      "0:v:0",
      "-vf",
      `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=increase,format=rgb24,crop=${size}:${size},setsar=1`,
      "-r",
      fps,
      "-compression_level",
      "1",
      join(frames, "pip_%06d.png"),
    ],
    undefined,
    listen
      ? (text) => {
          hasAudio ||= /^\s*Stream #0:\d+[^\n]*: Audio:/m.test(text);
        }
      : undefined,
  );
  const count = readdirSync(frames).length;
  for (let i = 0; i < Math.min(count, instructions.length); i++) {
    const frame = instructions[i];
    if (frame.card && frame.card.alpha >= 0.999) continue;
    frame.pipFile = join(frames, `pip_${String(i + 1).padStart(6, "0")}.png`);
    // Both sides of a dissolve share a single narrator.
    if (frame.fade) frame.fade.from.pipFile = frame.pipFile;
  }
  return hasAudio ? { file, volume: pip.volume, at: 0, startAt: pip.startAt } : undefined;
});
