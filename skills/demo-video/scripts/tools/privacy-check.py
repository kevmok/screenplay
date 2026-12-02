#!/usr/bin/env python3
"""Privacy check: find emails, URLs, and hostnames on screen in a video.

Dumps the video's frames with ffmpeg, reads the text in each frame with macOS Vision
(ocr.swift, beside this file), and prints every frame whose text matches a pattern,
with its time, the match, its box in pixels, and the whole line. Run it on raw takes
to find what to blur, and on the final render before sharing it.

Usage, from the videos workspace (plain python3, no packages; needs ffmpeg and Xcode's swiftc):
  python3 _shared/tools/privacy-check.py <video> [options]

Options:
  --fps N            frames read per second (default 4). Use the video's frame rate to read every frame.
  --start S          start time in seconds (default 0)
  --duration D       seconds to check (default: to the end)
  --pattern P        flag text matching P, a case-insensitive regex or a built-in name:
                     email (any "name@", finished or not), url (http, https, or www),
                     host (a name ending in a common domain such as .com or .io),
                     config (your own terms from the workspace's config.local.json: identity.email
                     and its local part, and the host of every URL in the file, such as each sign-in
                     site's url and each app's URL, each with its first label when that's 8 characters
                     or more, which catches a URL half typed). Set VIDEOS_CONFIG to read another file.
                     Repeat it for more. Default: email, url, host.
  --ignore A         ignore a match when regex A, or a built-in name below, is found in it. Repeat it
                     for more. It applies to every pattern. (--allow, its old name, still works.)
  Ignored by default, for every pattern but config, whose terms always flag:
                     placeholder-hosts, the sample hosts apps show in questions and forms: any host
                     starting with example. or company., such as company.example-app.com
                     local-hosts, the local addresses code samples show: localhost, 127.0.0.1, 0.0.0.0,
                     and text recognition's misreads of localhost, such as http://locathost:3000
  --no-default-ignore  ignore only what --ignore names (--no-default-allow still works)
  --show-ignored     also list what was ignored (--show-allowed still works)
  --jobs N           text recognition processes run at once (default: half the CPU cores, up to 8)
  --frames DIR       keep the dumped frames in DIR, which must be new or empty (default: a temp folder,
                     deleted afterward)

Examples:
  python3 _shared/tools/privacy-check.py <take>/output.mp4 --fps 10
  python3 _shared/tools/privacy-check.py <series>/<slug>/exports/<render>.mp4 --fps 60 \\
      --pattern email --pattern url --pattern host --pattern config

Reading the report:
  - Look at every flagged frame. Text recognition misreads motion, crossfades, and icons, so expect
    some noise, such as "instantly@" for an icon after a word, or "companv.example-app.com" for a
    placeholder. A real leak can also be a partial one, such as a URL half typed before its blur starts.
  - A blur that misses one frame hides between sampled frames. For a final render, use --fps with its
    frame rate. On a 10-core M-series Mac that reads 13 to 17 frames a second, so a 2.5-minute render
    at 60 fps takes 10 to 12 minutes.
  - Times are the sampled frame's time, to within a frame or so. Check a leak's exact frames at the
    render's frame rate over a short --start and --duration.
  - Add --pattern config, or your own instance name and email as --pattern values. They catch
    partial or misread text that the built-ins miss. Keep personal values in config or on the
    command line, not in this file.

The first run compiles ocr.swift into _shared/tools/.cache/ocr, which Git ignores.
Exit codes: 0 nothing flagged, 1 something flagged, 2 usage or tool error,
3 not macOS (the check needs macOS Vision text recognition and doesn't run elsewhere).
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
SWIFT_SOURCE = HERE / "ocr.swift"
OCR_BINARY = HERE / ".cache" / "ocr"
WORKSPACE = HERE.parent.parent

BUILT_IN = {
    "email": r"[A-Z0-9._%+-]+@(?:[A-Z0-9-]+(?:\.[A-Z0-9-]+)*)?",
    "url": r"\b(?:https?://|www\.)[^\s\"'<>]*[^\s\"'<>.,;:!?)\]}]",
    "host": r"\b(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+"
    r"(?:com|net|org|io|dev|ai|app|cloud|co|edu|gov|us|uk|ca|de|info|biz|me|tech|xyz)\b",
    # Hosts that apps show as sample answers, such as "Example: https://company.example-app.com".
    "placeholder-hosts": r"(?:^|[/@.])(?:example|company)\.",
    # Local addresses in code samples. "loca" plus anything up to a port or path, since text
    # recognition reads http://localhost:3000 as http://locathost:3000 or http://localhd; a host
    # with a dot, such as localbank.com, doesn't match.
    "local-hosts": r"//(?:loca[^\s./]*|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/;|]|$)",
}
DEFAULT_PATTERNS = ["email", "url", "host"]
DEFAULT_IGNORE = ["placeholder-hosts", "local-hosts"]

NOT_MACOS = 3


def die(message, code=2):
    print(f"privacy-check: {message}", file=sys.stderr)
    sys.exit(code)


def parse_args():
    parser = argparse.ArgumentParser(
        prog="privacy-check.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("video")
    parser.add_argument("--fps", type=float, default=4.0)
    parser.add_argument("--start", type=float, default=0.0)
    parser.add_argument("--duration", type=float)
    parser.add_argument("--pattern", action="append", dest="patterns")
    parser.add_argument("--ignore", "--allow", action="append", default=[], dest="ignore")
    parser.add_argument("--no-default-ignore", "--no-default-allow", action="store_true", dest="no_default_ignore")
    parser.add_argument("--show-ignored", "--show-allowed", action="store_true", dest="show_ignored")
    parser.add_argument("--jobs", type=int, default=max(1, min(8, (os.cpu_count() or 2) // 2)))
    parser.add_argument("--frames")
    return parser.parse_args()


def config_urls(node, key=""):
    """Every http or https URL in the config, in file order. Notes (keys starting with _) and values
    that still hold a <placeholder> are skipped."""
    if key.startswith("_"):
        return []
    if isinstance(node, str):
        return [node] if re.match(r"https?://", node) and not re.search(r"<[^<>]+>", node) else []
    if isinstance(node, dict):
        return [url for k, v in node.items() for url in config_urls(v, k)]
    if isinstance(node, list):
        return [url for v in node for url in config_urls(v)]
    return []


def config_terms():
    """The user's email and the hosts of every URL in config.local.json, for --pattern config."""
    path = Path(os.environ["VIDEOS_CONFIG"]) if os.environ.get("VIDEOS_CONFIG") else WORKSPACE / "config.local.json"
    try:
        config = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as e:
        die(f"--pattern config reads {path}, and couldn't: {e}")

    def value(key):
        v = config
        for part in key.split("."):
            v = v.get(part) if isinstance(v, dict) else None
        return v if isinstance(v, str) and v and not re.search(r"<[^<>]+>", v) else None

    terms = []
    email = value("identity.email")
    if email:
        terms.append(email)
        local = email.split("@")[0]
        if len(local) >= 4:
            terms.append(local)
    for url in config_urls(config):
        host = urlparse(url).hostname
        if host:
            terms.append(host)
            first = host.split(".")[0]
            if host.count(".") >= 2 and len(first) >= 8:
                terms.append(first)
    if not terms:
        die(f"--pattern config found no identity.email and no URLs in {path}")
    return list(dict.fromkeys(terms))


def compile_patterns(names, flag):
    compiled = []
    for p in names:
        if p == "config" and flag == "--pattern":
            compiled += [("config", re.compile(re.escape(term), re.IGNORECASE)) for term in config_terms()]
            continue
        try:
            compiled.append((p, re.compile(BUILT_IN.get(p, p), re.IGNORECASE)))
        except re.error as e:
            die(f"bad {flag} regex {p!r}: {e}")
    return compiled


def ocr_binary():
    """Compile ocr.swift on first run, and again whenever the source changes."""
    if OCR_BINARY.exists() and OCR_BINARY.stat().st_mtime >= SWIFT_SOURCE.stat().st_mtime:
        return OCR_BINARY
    swiftc = shutil.which("swiftc")
    if not swiftc:
        die("needs swiftc to build its text recognizer. Install Xcode's command line tools: xcode-select --install")
    OCR_BINARY.parent.mkdir(exist_ok=True)
    print(f"Compiling {SWIFT_SOURCE.name} (first run only)...", file=sys.stderr)
    built = subprocess.run([swiftc, "-O", "-o", str(OCR_BINARY), str(SWIFT_SOURCE)])
    if built.returncode != 0:
        die("couldn't compile ocr.swift; see the swiftc output above")
    return OCR_BINARY


def dump_frames(args, folder):
    cmd = ["ffmpeg", "-v", "error", "-y", "-ss", str(args.start)]
    if args.duration is not None:
        cmd += ["-t", str(args.duration)]
    cmd += ["-i", args.video, "-vf", f"fps={args.fps}", "-q:v", "2", str(folder / "f%06d.jpg")]
    if subprocess.run(cmd).returncode != 0:
        die(f"ffmpeg couldn't read frames from {args.video}")
    frames = sorted(folder.glob("f*.jpg"))
    if not frames:
        die(f"no frames in {args.video} from {args.start} s")
    return frames


def read_text(binary, frames, jobs):
    """Returns {frame path: [(x, y, w, h, text), ...]}."""
    size = max(1, min(1000, -(-len(frames) // jobs)))
    chunks = [frames[i : i + size] for i in range(0, len(frames), size)]

    def run(chunk):
        return subprocess.run([str(binary)] + [str(f) for f in chunk], capture_output=True, text=True)

    lines = {}
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        for done in pool.map(run, chunks):
            if done.returncode != 0:
                die(f"text recognition failed:\n{done.stderr.strip()}")
            for row in done.stdout.splitlines():
                path, x, y, w, h, text = row.split("\t", 5)
                lines.setdefault(path, []).append((int(x), int(y), int(w), int(h), text))
    return lines


def find_hits(text_lines, patterns, ignore, default_ignore):
    """Returns (flagged, ignored) lists of (match, box, line) for one frame. The default ignores
    never hide a match that overlaps one of the user's config terms."""
    flagged, ignored = [], []
    for x, y, w, h, text in text_lines:
        spans = []
        for name, rx in patterns:
            spans += [(m.start(), m.end(), name == "config") for m in rx.finditer(text) if m.end() > m.start()]
        # Keep the longest match where matches overlap, so a URL's host isn't listed twice.
        kept = []
        for s, e, _ in sorted(spans, key=lambda span: span[0] - span[1]):
            if not any(s < ke and e > ks for ks, ke in kept):
                kept.append((s, e))
        for s, e in sorted(kept):
            match = text[s:e]
            hit = (match, (x, y, w, h), text)
            mine = any(config and cs < e and ce > s for cs, ce, config in spans)
            rules = ignore if mine else default_ignore + ignore
            if any(rx.search(match) for _, rx in rules):
                ignored.append(hit)
            else:
                flagged.append(hit)
    return flagged, ignored


def ranges(times, step):
    out = []
    for t in times:
        if out and t - out[-1][1] <= step * 1.5:
            out[-1][1] = t
        else:
            out.append([t, t])
    return out


def main():
    args = parse_args()
    if sys.platform != "darwin":
        die(
            f"needs macOS Vision text recognition, which only runs on macOS, and this is {sys.platform}. "
            "Nothing was checked. Run it on a Mac, or check the render by eye.",
            NOT_MACOS,
        )
    if not shutil.which("ffmpeg"):
        die("needs ffmpeg on the PATH (brew install ffmpeg)")
    if not Path(args.video).is_file():
        die(f"no video at {args.video}")
    if args.fps <= 0 or args.jobs < 1:
        die("--fps and --jobs must be positive")

    patterns = compile_patterns(args.patterns or DEFAULT_PATTERNS, "--pattern")
    default_ignore = [] if args.no_default_ignore else compile_patterns(DEFAULT_IGNORE, "--ignore")
    ignore = compile_patterns(args.ignore, "--ignore")
    binary = ocr_binary()

    if args.frames:
        folder = Path(args.frames)
        folder.mkdir(parents=True, exist_ok=True)
        if any(folder.iterdir()):
            die(f"--frames folder {folder} isn't empty")
    else:
        folder = Path(tempfile.mkdtemp(prefix="privacy-check-"))
    try:
        frames = dump_frames(args, folder)
        text = read_text(binary, frames, args.jobs)
    finally:
        if not args.frames:
            shutil.rmtree(folder, ignore_errors=True)

    step = 1 / args.fps
    flagged_times, flagged_matches, ignored_count = [], {}, 0
    print(f"{args.video}: read {len(frames)} frames at {args.fps:g} fps from {args.start:.2f} s")
    names = [p for p, _ in patterns]
    labels = [f"config ({names.count('config')} terms)" if p == "config" else p for p in dict.fromkeys(names)]
    print(f"Flagging: {', '.join(labels)}")
    if default_ignore:
        mine = " (never a config term)" if "config" in names else ""
        print(f"Ignoring by default{mine}: {', '.join(p for p, _ in default_ignore)}")
    if ignore:
        print(f"Ignoring: {', '.join(p for p, _ in ignore)}")
    for n, frame in enumerate(frames):
        t = args.start + n * step
        flagged, ignored = find_hits(text.get(str(frame), []), patterns, ignore, default_ignore)
        ignored_count += len(ignored)
        shown = flagged + (ignored if args.show_ignored else [])
        for i, (match, (x, y, w, h), line) in enumerate(shown):
            label = f"{t:8.2f} s" if i == 0 else " " * 10
            note = "  (ignored)" if i >= len(flagged) else ""
            print(f"{label}  {match}  [{x},{y},{w},{h}]  \"{line}\"{note}")
        if flagged:
            flagged_times.append(t)
            for match in dict.fromkeys(m for m, _, _ in flagged):
                flagged_matches.setdefault(match, []).append(t)

    if ignored_count:
        extra = "" if args.show_ignored else " (--show-ignored lists them)"
        print(f"Ignored {ignored_count} matches{extra}.")
    if not flagged_times:
        print(f"Clean: nothing flagged in {len(frames)} frames.")
        return 0
    spans = ", ".join(f"{a:.2f}" if a == b else f"{a:.2f}-{b:.2f}" for a, b in ranges(flagged_times, step))
    print(f"FLAGGED: {len(flagged_times)} of {len(frames)} frames, at {spans} s")
    for match, times in sorted(flagged_matches.items(), key=lambda kv: kv[1][0]):
        print(f"  {match}: {len(times)} frames, first at {times[0]:.2f} s")
    return 1


if __name__ == "__main__":
    sys.exit(main())
