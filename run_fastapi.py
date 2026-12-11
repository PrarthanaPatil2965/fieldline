"""Start the Fieldline server (FastAPI + Uvicorn).

Uses the repository virtual environment when it exists, loads .env, and
fails early with a clear message on an unsupported Python version.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENV_PYTHON = ROOT / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")

if VENV_PYTHON.exists() and Path(sys.executable).resolve() != VENV_PYTHON.resolve():
    os.execv(str(VENV_PYTHON), [str(VENV_PYTHON), str(Path(__file__).resolve())])

if sys.version_info < (3, 10):
    sys.exit(f"Fieldline needs Python 3.10 or newer (found {sys.version.split()[0]}). "
             "Create the virtual environment with a newer Python, e.g. `python3.11 -m venv .venv`.")

env_file = ROOT / ".env"
if env_file.is_file():
    for line in env_file.read_text(encoding="utf-8").splitlines():
        key, separator, value = line.partition("=")
        key = key.strip()
        if separator and key and not key.startswith("#") and not os.environ.get(key):
            os.environ[key] = value.strip().strip("\"'")

try:
    import uvicorn
except ImportError:
    sys.exit("Dependencies are missing. Run: .venv/bin/python -m pip install -r requirements.txt "
             "(Windows: .venv\\Scripts\\python.exe -m pip install -r requirements.txt)")

# On a hosting platform (Railway sets RAILWAY_ENVIRONMENT) listen on all interfaces.
host = os.environ.get("HOST") or ("0.0.0.0" if os.environ.get("RAILWAY_ENVIRONMENT") else "127.0.0.1")
port = int(os.environ.get("PORT", "4173"))
print(f"Fieldline running at http://{host}:{port}  (API docs: /docs)")
uvicorn.run("api.main:app", host=host, port=port)
