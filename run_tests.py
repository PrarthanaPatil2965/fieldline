"""Run the FastAPI tests using the repo virtual environment when available."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENV_PYTHON = ROOT / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")

if VENV_PYTHON.exists() and Path(sys.executable).resolve() != VENV_PYTHON.resolve():
    command = [str(VENV_PYTHON), "-m", "unittest", "discover", "-s", "api/tests", "-t", ".", "-v"]
else:
    command = [sys.executable, "-m", "unittest", "discover", "-s", "api/tests", "-t", ".", "-v"]

raise SystemExit(subprocess.run(command, cwd=ROOT).returncode)
