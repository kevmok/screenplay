/**
 * Output frames that come out the same, found before they are drawn. A demo holds still a lot:
 * runs of frames with the same page, camera, cursor and overlays. Each run is drawn once and its
 * pixels sent again for the rest of it, which is the same video, bit for bit, for less work.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FrameInstruction } from "./draw.js";

export interface Collapsed {
  /** The frames to draw, in order. */
  drawn: FrameInstruction[];
  /** How many output frames each drawn frame stands for, in the same order. */
  repeats: number[];
}

/**
 * The screencast sends a new frame whenever Chromium paints, and a page that paints without
 * changing (a blinking caret's off phase, a spinner under a dialog) sends the same picture again
 * as a new file. Two neighbouring files with the same bytes decode to the same pixels, so the
 * later one is drawn as the earlier. Only files of the same size are read and compared: a JPEG of
 * other pixels almost always has another size, so few files are read.
 */
export function sameSourceFiles(
  framesDir: string,
  files: ReadonlyArray<string>,
): Map<string, string> {
  const same = new Map<string, string>();
  const sizes = new Map<string, number>();
  const sizeOf = (file: string) => {
    let size = sizes.get(file);
    if (size === undefined) {
      size = statSync(join(framesDir, file)).size;
      sizes.set(file, size);
    }
    return size;
  };
  let last: { file: string; bytes: Buffer } | undefined;
  const bytesOf = (file: string) => {
    if (last?.file !== file) last = { file, bytes: readFileSync(join(framesDir, file)) };
    return last.bytes;
  };
  for (let i = 1; i < files.length; i++) {
    const a = files[i - 1],
      b = files[i];
    if (a === b || same.has(b) || sizeOf(a) !== sizeOf(b)) continue;
    const bytesA = bytesOf(a);
    if (bytesA.equals(bytesOf(b))) same.set(b, same.get(a) ?? a);
  }
  return same;
}

/**
 * The plan with each run of equal frames drawn once. Frames are equal when every field of their
 * instructions is, once source files with the same bytes are named as one: so a frame with a
 * new pipFile, a ripple, a key or caption fading, a spotlight or card moving, or motion blur, differs from its
 * neighbours and is drawn.
 */
export function collapseRepeats(
  instructions: ReadonlyArray<FrameInstruction>,
  framesDir: string,
): Collapsed {
  const same = sameSourceFiles(
    framesDir,
    instructions.map((f) => f.file),
  );
  const drawn: FrameInstruction[] = [];
  const repeats: number[] = [];
  let previous = "";
  for (const f of instructions) {
    const named = same.has(f.file) ? { ...f, file: same.get(f.file)! } : f;
    const key = JSON.stringify(named);
    if (drawn.length && key === previous) {
      repeats[repeats.length - 1]++;
      continue;
    }
    drawn.push(named);
    repeats.push(1);
    previous = key;
  }
  return { drawn, repeats };
}
