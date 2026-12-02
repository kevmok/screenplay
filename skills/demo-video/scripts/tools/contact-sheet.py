#!/usr/bin/env python3
# /// script
# dependencies = ["pillow"]
# ///
"""Contact sheet: a grid of frames from a video, each labeled with its time in seconds.

Use it to review a take or a render at a glance: every beat, a stretch at a fixed step,
or a crop around one element.

Usage, from the videos workspace (needs ffmpeg and Pillow; uv installs Pillow on the fly):
  uv run _shared/tools/contact-sheet.py <video> <out.jpg|png> --times 1,4.5,12.25 [options]
  uv run _shared/tools/contact-sheet.py <video> <out.jpg|png> --every 2 [--from 10] [--to 40] [options]
  Or, with Pillow installed: python3 _shared/tools/contact-sheet.py ...

Options:
  --times T,T,...  frames at these times, in seconds
  --every STEP     a frame every STEP seconds, from --from (default 0) to --to (default: the end)
  --cols N         tiles per row (default 6)
  --width PX       tile width (default 384)
  --crop W:H:X:Y   crop each frame first, in the video's pixels (ffmpeg's crop order)

Example:
  uv run _shared/tools/contact-sheet.py <series>/<slug>/exports/<render>.mp4 \\
      "$TMPDIR/sheet.jpg" --times 0.5,9.5,35,53,66,80,92,105,118,134,141,145
"""
import argparse
import io
import subprocess
import sys

try:
    from PIL import Image, ImageDraw
except ImportError:
    sys.exit("contact-sheet: needs Pillow. Run it with: uv run _shared/tools/contact-sheet.py ...")


def fail(message):
    print(f"contact-sheet: {message}", file=sys.stderr)
    sys.exit(2)


def duration(video):
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video],
        capture_output=True, text=True,
    )
    try:
        return float(probe.stdout.strip())
    except ValueError:
        fail(f"ffprobe couldn't read the length of {video}")


def frame(video, t, crop, width):
    vf = (f"crop={crop}," if crop else "") + f"scale={width}:-1"
    grab = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", video, "-frames:v", "1", "-vf", vf,
         "-f", "image2pipe", "-vcodec", "png", "-"],
        capture_output=True,
    )
    if grab.returncode != 0 or not grab.stdout:
        return None
    return Image.open(io.BytesIO(grab.stdout)).convert("RGB")


def main():
    parser = argparse.ArgumentParser(
        prog="contact-sheet.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("video")
    parser.add_argument("out")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--times", help="comma-separated times in seconds")
    group.add_argument("--every", type=float, help="step in seconds")
    parser.add_argument("--from", dest="start", type=float, default=0.0)
    parser.add_argument("--to", dest="end", type=float)
    parser.add_argument("--cols", type=int, default=6)
    parser.add_argument("--width", type=int, default=384)
    parser.add_argument("--crop")
    args = parser.parse_args()

    if args.times:
        try:
            times = [float(t) for t in args.times.split(",") if t.strip()]
        except ValueError:
            fail(f"--times must be numbers separated by commas, not {args.times!r}")
    else:
        if args.every <= 0:
            fail("--every must be positive")
        end = args.end if args.end is not None else duration(args.video)
        times, t = [], args.start
        while t <= end + 1e-6:
            times.append(round(t, 3))
            t += args.every
    if not times:
        fail("no times to show")

    tiles = []
    for t in times:
        im = frame(args.video, t, args.crop, args.width)
        if im is None:
            print(f"contact-sheet: no frame at {t:g} s, skipped", file=sys.stderr)
            continue
        draw = ImageDraw.Draw(im)
        draw.rectangle([0, 0, 70, 22], fill=(200, 0, 0))
        draw.text((4, 4), f"{t:.1f}" if t == round(t, 1) else f"{t:.2f}", fill=(255, 255, 255))
        tiles.append(im)
    if not tiles:
        fail(f"no frames read from {args.video}")

    w, h = tiles[0].size
    cols = max(1, min(args.cols, len(tiles)))
    rows = (len(tiles) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * w, rows * h), "white")
    for i, im in enumerate(tiles):
        sheet.paste(im, ((i % cols) * w, (i // cols) * h))
    sheet.save(args.out, quality=80)
    print(f"wrote {args.out}: {len(tiles)} frames, {cols} x {rows}")


if __name__ == "__main__":
    main()
