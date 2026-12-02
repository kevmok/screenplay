#!/usr/bin/env python3
# /// script
# dependencies = ["pillow", "numpy"]
# ///
"""Measure lines of text in a frame, to place overlay marker boxes.

Finds the lines of text inside a region of a frame. For each line it prints the rows it spans,
its word count, and where it starts and ends, then the x range of each of its first 18 words.
Coordinates are the frame's own pixels, so they go straight into a mark cue's box in the
overlay cue file (see overlays.py). Measure on a frame of the edit's base footage, not a raw
take, since the footage builder may zoom or crop.

Usage, from the videos workspace (needs Pillow and numpy, plus ffmpeg for --at; uv installs the packages):
  uv run _shared/tools/measure-lines.py <image> <x0> <x1> <y0> <y1> [options]
  uv run _shared/tools/measure-lines.py <video> <x0> <x1> <y0> <y1> --at <seconds> [options]
  Or, with Pillow and numpy installed: python3 _shared/tools/measure-lines.py ...

  x0 x1 y0 y1        the region to search, in pixels
Options:
  --at S             read the frame at S seconds of a video
  --threshold N      a pixel darker than N (0 to 255) counts as text (default 130)
  --light            look for light text on a dark background instead: lighter than N counts
  --gap N            a run of more than N blank columns ends a word (default 7)

Example, on a frozen prompt in a video's base footage:
  uv run _shared/tools/measure-lines.py <series>/<slug>/edit/assets/footage/base.mp4 \\
      680 1300 405 435 --at 40 --gap 5
  y 413-428: 4 words, x 696-1265 :: [(696, 1038), (1045, 1115), (1122, 1143), (1150, 1265)]
  Its marker m1a covers the last three words with 5 to 7 px of padding: box [1038, 408, 232, 26].
  Tight or monospace text runs words together at the default --gap; lower it to split them.
"""
import argparse
import io
import subprocess
import sys

try:
    import numpy as np
    from PIL import Image
except ImportError:
    sys.exit("measure-lines: needs Pillow and numpy. Run it with: uv run _shared/tools/measure-lines.py ...")


def fail(message):
    print(f"measure-lines: {message}", file=sys.stderr)
    sys.exit(2)


def load(source, at):
    if at is None:
        try:
            return Image.open(source)
        except OSError as e:
            fail(f"can't open {source} as an image ({e}); for a video, add --at <seconds>")
    grab = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", str(at), "-i", source, "-frames:v", "1",
         "-f", "image2pipe", "-vcodec", "png", "-"],
        capture_output=True,
    )
    if grab.returncode != 0 or not grab.stdout:
        fail(f"no frame at {at} s in {source}")
    return Image.open(io.BytesIO(grab.stdout))


def main():
    parser = argparse.ArgumentParser(
        prog="measure-lines.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("source")
    parser.add_argument("x0", type=int)
    parser.add_argument("x1", type=int)
    parser.add_argument("y0", type=int)
    parser.add_argument("y1", type=int)
    parser.add_argument("--at", type=float)
    parser.add_argument("--threshold", type=int, default=130)
    parser.add_argument("--light", action="store_true")
    parser.add_argument("--gap", type=int, default=7)
    args = parser.parse_args()
    x0, x1, y0, y1 = args.x0, args.x1, args.y0, args.y1

    im = np.array(load(args.source, args.at).convert("L")).astype(int)
    region = im[y0:y1, x0:x1]
    if region.size == 0:
        fail(f"the region x {x0}-{x1}, y {y0}-{y1} is outside the {im.shape[1]} x {im.shape[0]} frame")
    ink = region > args.threshold if args.light else region < args.threshold

    rows = np.where(ink.sum(axis=1) > 0)[0]
    groups = []
    if len(rows):
        s = p = rows[0]
        for y in rows[1:]:
            if y > p + 2:
                groups.append((s, p))
                s = y
            p = y
        groups.append((s, p))
    if not groups:
        print("no text found; try another --threshold, or --light for light text")
        return

    for a, b in groups:
        cols = ink[a : b + 1].sum(axis=0)
        words, in_word, blank = [], False, 0
        for j, v in enumerate(cols):
            if v > 0:
                if not in_word:
                    ws, in_word = j, True
                blank, we = 0, j
            elif in_word:
                blank += 1
                if blank > args.gap:
                    words.append((ws + x0, we + x0))
                    in_word = False
        if in_word:
            words.append((ws + x0, we + x0))
        print(f"y {a + y0}-{b + y0}: {len(words)} words, x {words[0][0]}-{words[-1][1]} :: {words[:18]}")


if __name__ == "__main__":
    main()
