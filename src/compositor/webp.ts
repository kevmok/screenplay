/**
 * Animated WebP: libwebp through ffmpeg. The frames are drawn as RGBA at the WebP's size and
 * frame rate, like a GIF's, and handed to libwebp as RGB, so libwebp makes its own YUV from them
 * (lossy) or keeps them as they are (lossless), and they never pass through video's 4:2:0.
 */
import { execFileSync } from "node:child_process";
import { Effect } from "effect";
import type { ScenarioConfig } from "../types.js";
import { FfmpegError } from "../errors.js";
import { findFfmpeg } from "../ffmpeg.js";

/** Whether the ffmpeg screenplay runs has libwebp's animated encoder, checked once a process. */
let hasEncoder: boolean | undefined;

/**
 * Fails, naming the ffmpeg, when it cannot write an animated WebP. The ffmpeg-static binary
 * screenplay installs has `libwebp_anim`; an ffmpeg from FFMPEG_PATH or PATH may not (Homebrew's
 * has no libwebp). Checked before a frame is drawn.
 */
export const checkWebpEncoder: Effect.Effect<void, FfmpegError> = Effect.flatMap(
  findFfmpeg,
  (bin) =>
    Effect.suspend(() => {
      hasEncoder ??= encoders(bin).includes(" libwebp_anim ");
      return hasEncoder
        ? Effect.void
        : Effect.fail(
            new FfmpegError({
              message: `${bin} has no libwebp_anim encoder, so it cannot write an animated WebP. Unset FFMPEG_PATH to use the ffmpeg screenplay installs, point it at an ffmpeg built with --enable-libwebp, or render a GIF.`,
            }),
          );
    }),
);

function encoders(bin: string): string {
  try {
    return execFileSync(bin, ["-hide_banner", "-encoders"], { encoding: "utf8" });
  } catch {
    // An ffmpeg that cannot list its encoders cannot be trusted to have this one.
    return "";
  }
}

/**
 * ffmpeg's arguments for an animated WebP from RGB frames, after any `fps` or `scale` filter.
 */
export const webpEncoder = (cfg: ScenarioConfig): string[] => {
  const { quality, lossless, loop } = cfg.output.webp;
  return [
    "-c:v",
    "libwebp_anim",
    "-pix_fmt",
    "bgra",
    ...(lossless ? ["-lossless", "1"] : ["-lossless", "0", "-quality", String(quality)]),
    "-loop",
    loop ? "0" : "1",
  ];
};
