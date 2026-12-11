"""Start Uvicorn with the repository virtual environment when it exists."""

from __future__ import annotations

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENV_PYTHON = ROOT / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")

if VENV_PYTHON.exists() and Path(sys.executable).resolve() != VENV_PYTHON.resolve():
    os.execv(str(VENV_PYTHON), [str(VENV_PYTHON), str(Path(__file__).resolve())])

env_file = ROOT / ".env"
if env_file.is_file():
    for line in env_file.read_text(encoding="utf-8").splitlines():
        key, separator, value = line.partition("=")
        if separator and key.strip() == "SARVAM_API_KEY" and not os.environ.get("SARVAM_API_KEY"):
            os.environ["SARVAM_API_KEY"] = value.strip().strip("\"'")

import uvicorn

uvicorn.run("api.main:app", host="127.0.0.1", port=4173)
