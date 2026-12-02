#!/usr/bin/env python3
"""Writes ../compositions/overlays.html from ../overlays.json with the shared overlay generator,
_shared/tools/overlays.py. Its docstring documents the cue file.

Usage, from anywhere: python3 <this file>
It expects this edit at <videos workspace>/<series>/<slug>/edit/.
"""
import subprocess
import sys
from pathlib import Path

EDIT = Path(__file__).resolve().parent.parent
GENERATOR = EDIT.parents[2] / "_shared" / "tools" / "overlays.py"
sys.exit(subprocess.call([sys.executable, str(GENERATOR), str(EDIT / "overlays.json"), str(EDIT / "compositions" / "overlays.html")]))
