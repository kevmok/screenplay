#!/usr/bin/env python3
"""Overlay generator: writes a video's Hyperframes overlay layer (captions, "Sped up" badges,
highlight markers, numbered callouts, and app chips) from a JSON cue file.

Usage, from the videos workspace (plain python3, no packages):
  python3 _shared/tools/overlays.py <cues.json> <out.html>
  e.g. python3 _shared/tools/overlays.py <series>/<slug>/edit/overlays.json \\
         <series>/<slug>/edit/compositions/overlays.html

The layer mounts at 0 on the root timeline, so every time is a root-timeline second: take
scene times from the edit's timeline.json. Each cue animates in at `start` and out at `end`;
its clip opens 0.1 s before `start` and closes 0.4 s after `end`. The classes (row, pill,
badge, app-chip, marker, callout) come from the edit's styles.css.

The cue file:
  header     lines of the comment at the top of the layer
  end        the timeline's length in seconds (default: the last cue's end + 0.6)
  width, height   the frame (default 1920 x 1080)
  tracks     Hyperframes track numbers (all optional):
               chip (default 3) and badge (14): one track each
               pills (default [5, 4]): captions take these in turn, so neighbors never share one
               firstMarker (default 21): markers, and callouts without their own track, count up from here
               callout: one track for every callout, instead of counting with the markers
  sections   a list of {"title": ..., "cues": [...]}; each title becomes a comment before its cues.
             A section without a title adds no comment. Other keys, such as a section's "note" or a
             top-level "_readme", are for people, and the layer doesn't show them.

Cue kinds. Every cue has kind, id, start, and end.
  pill     a caption: text; row (default "center bottom-1"), class (default "pill";
           e.g. "pill strong" or "pill narrow"), style (extra inline CSS, e.g. "top: 430px")
  badge    a "Sped up" badge: row (default "right top-1"), text (default "Sped up")
  chip     an app chip: text, the app's name
  mark     a highlight: box, [left, top, width, height] in frame pixels. Measure it on a frame
           of the footage with measure-lines.py.
  callout  a numbered note: number, text, top (px)
A pill's or badge's row gets the id "r-" plus its own id minus a "p-" or "b-" prefix; set
rowId to choose another.
"""
import json
import sys
from pathlib import Path

DEFAULT_TRACKS = {"chip": 3, "badge": 14, "pills": [5, 4], "firstMarker": 21, "callout": None}
REQUIRED = {"pill": ["text"], "badge": [], "chip": ["text"], "mark": ["box"], "callout": ["number", "text", "top"]}


def fail(message):
    print(f"overlays: {message}", file=sys.stderr)
    sys.exit(2)


def load(path):
    try:
        data = json.loads(Path(path).read_text())
    except (OSError, json.JSONDecodeError) as e:
        fail(f"can't read {path}: {e}")
    if not isinstance(data.get("sections"), list) or not any(s.get("cues") for s in data["sections"]):
        fail(f"{path} needs a sections list with at least one cue")
    for section in data["sections"]:
        for cue in section.get("cues", []):
            kind, cid = cue.get("kind"), cue.get("id", "?")
            if kind not in REQUIRED:
                fail(f"cue {cid}: unknown kind {kind!r}; use one of {', '.join(REQUIRED)}")
            missing = [k for k in ["id", "start", "end"] + REQUIRED[kind] if k not in cue]
            if missing:
                fail(f"cue {cid}: missing {', '.join(missing)}")
    return data


def row_id(cue):
    if "rowId" in cue:
        return cue["rowId"]
    cid = cue["id"]
    return "r-" + (cid[2:] if cid[:2] in ("p-", "b-") else cid)


def build(data):
    tracks = {**DEFAULT_TRACKS, **data.get("tracks", {})}
    width, height = data.get("width", 1920), data.get("height", 1080)
    cues = [c for s in data["sections"] for c in s["cues"]]
    end = data.get("end", round(max(c["end"] for c in cues) + 0.6, 2))

    html, calls = [], []
    pill_count = 0
    marker_track = tracks["firstMarker"] - 1
    for section in data["sections"]:
        if section.get("title"):
            html.append(f"\n    <!-- {section['title']} -->")
        for c in section["cues"]:
            kind, cid, t0, t1 = c["kind"], c["id"], c["start"], c["end"]
            start = round(max(0, t0 - 0.1), 2)
            dur = round(t1 - t0 + 0.4, 2)
            clip = f'data-start="{start}" data-duration="{dur}"'
            if kind == "pill":
                track = tracks["pills"][pill_count % len(tracks["pills"])]
                pill_count += 1
                style = f' style="{c["style"]}"' if c.get("style") else ""
                row = c.get("row", "center bottom-1")
                cls = c.get("class", "pill")
                html.append(
                    f'    <div id="{row_id(c)}" class="clip row {row}" {clip} data-track-index="{track}"{style}>\n'
                    f'      <div id="{cid}" class="{cls}">{c["text"]}</div>\n    </div>'
                )
                calls.append(f'        pill("{cid}", {t0}, {t1});')
            elif kind == "badge":
                row = c.get("row", "right top-1")
                text = c.get("text", "Sped up")
                html.append(
                    f'    <div id="{row_id(c)}" class="clip row {row}" {clip} data-track-index="{tracks["badge"]}">\n'
                    f'      <div id="{cid}" class="badge speed"><span class="ff-icon"></span>{text}</div>\n    </div>'
                )
                calls.append(f'        pill("{cid}", {t0}, {t1});')
            elif kind == "chip":
                html.append(
                    f'    <div id="{cid}" class="clip app-chip" {clip} data-track-index="{tracks["chip"]}">'
                    f'<span class="dot"></span>{c["text"]}</div>'
                )
                calls.append(f'        slide("{cid}", {t0}, {t1});')
            elif kind == "mark":
                marker_track += 1
                x, y, w, h = c["box"]
                html.append(
                    f'    <div id="{cid}" class="clip marker" {clip} data-track-index="{marker_track}" '
                    f'style="left: {x}px; top: {y}px; width: {w}px; height: {h}px"></div>'
                )
                calls.append(f'        mark("{cid}", {t0}, {t1});')
            elif kind == "callout":
                if tracks["callout"] is None:
                    marker_track += 1
                    track = marker_track
                else:
                    track = tracks["callout"]
                html.append(
                    f'    <div id="{cid}" class="clip callout" {clip} data-track-index="{track}" '
                    f'style="top: {c["top"]}px"><span class="num">{c["number"]}</span>{c["text"]}</div>'
                )
                calls.append(f'        slide("{cid}", {t0}, {t1});')

    header = "\n         ".join(data.get("header", []))
    comment = f"    <!-- {header} -->\n" if header else ""
    nl = "\n"
    return f'''<template id="overlays-template">
  <div
    id="overlays"
    data-composition-id="overlays"
    data-start="0"
    data-width="{width}"
    data-height="{height}"
    style="position: relative; width: {width}px; height: {height}px;"
  >
{comment}{nl.join(html)}

    <script>
      (function () {{
        window.__timelines = window.__timelines || {{}};
        // The render compiler edits every literal copy of this composition's id
        // attribute, including one inside a script, so build the selector from parts.
        const ID = "overlays";
        const SCOPE = "[data-composition-" + "id='" + ID + "'] ";
        const tl = gsap.timeline({{ paused: true }});
        const q = (id) => SCOPE + "#" + id;
        // A pill or badge: rise in, then fade up and out.
        function pill(id, t0, t1) {{
          tl.fromTo(q(id), {{ opacity: 0, y: 16 }}, {{ opacity: 1, y: 0, duration: 0.32, ease: "expo.out" }}, t0);
          tl.to(q(id), {{ opacity: 0, y: -8, duration: 0.24, ease: "power2.in" }}, t1);
        }}
        // An app chip or callout: slide in from the left.
        function slide(id, t0, t1) {{
          tl.fromTo(q(id), {{ opacity: 0, x: -24 }}, {{ opacity: 1, x: 0, duration: 0.4, ease: "expo.out" }}, t0);
          tl.to(q(id), {{ opacity: 0, x: -12, duration: 0.25, ease: "power2.in" }}, t1);
        }}
        // A marker: sweep in from the left, hold, fade.
        function mark(id, t0, t1) {{
          tl.fromTo(q(id), {{ opacity: 0, scaleX: 0.1, transformOrigin: "left center" }}, {{ opacity: 0.42, scaleX: 1, duration: 0.45, ease: "expo.out" }}, t0);
          tl.to(q(id), {{ opacity: 0, duration: 0.22, ease: "power2.in" }}, t1);
        }}

{nl.join(calls)}

        tl.set({{}}, {{}}, {end});
        window.__timelines[ID] = tl;
      }})();
    </script>
  </div>
</template>
''', len(cues), end


def main():
    if len(sys.argv) != 3:
        wants_help = len(sys.argv) == 2 and sys.argv[1] in ("-h", "--help")
        print(__doc__, file=sys.stdout if wants_help else sys.stderr)
        sys.exit(0 if wants_help else 2)
    source, out = sys.argv[1], Path(sys.argv[2])
    html, count, end = build(load(source))
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html)
    print(f"wrote {out}: {count} cues, timeline to {end} s")


if __name__ == "__main__":
    main()
