"""Server-side speech-to-text through Sarvam (saarika), so the browser never sees the API key.

The browser records a short clip, converts it to 16 kHz mono WAV and posts the raw bytes here.
This works for Indian languages and accents, and it does not depend on the browser's own
speech engine (which needs Google's servers and often fails on restricted networks).
"""

from __future__ import annotations

import json
import os
import uuid
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

_ENDPOINT = "https://api.sarvam.ai/speech-to-text"
_MODELS = ("saarika:v2.5", "saaras:v3")
MAX_AUDIO_BYTES = 3 * 1024 * 1024  # about 90 s of 16 kHz mono WAV
LANGUAGES = {"unknown", "en-IN", "hi-IN", "mr-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "od-IN", "pa-IN", "ta-IN", "te-IN"}


class SpeechError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code


def configured() -> bool:
    return bool(os.environ.get("SARVAM_API_KEY", "").strip())


def _multipart(fields: dict[str, str], audio: bytes) -> tuple[bytes, str]:
    boundary = "fieldline" + uuid.uuid4().hex
    parts = []
    for name, value in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n'.encode() + audio + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def transcribe(audio: bytes, language: str = "unknown") -> dict[str, str]:
    if not audio or audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
        raise SpeechError(400, "Send the recording as WAV audio.")
    if len(audio) > MAX_AUDIO_BYTES:
        raise SpeechError(413, "Recording is too long. Keep voice notes under about a minute.")
    if language not in LANGUAGES:
        language = "unknown"
    api_key = os.environ.get("SARVAM_API_KEY", "").strip()
    if not api_key:
        raise SpeechError(503, "Voice input needs SARVAM_API_KEY in .env (then restart the server).")
    last: SpeechError | None = None
    for model in _MODELS:
        body, content_type = _multipart({"model": model, "language_code": language}, audio)
        request = Request(_ENDPOINT, data=body, method="POST",
                          headers={"Content-Type": content_type, "api-subscription-key": api_key})
        try:
            with urlopen(request, timeout=30) as response:
                result = json.loads(response.read().decode("utf-8"))
        except HTTPError as exc:
            if exc.code in (401, 403):
                raise SpeechError(503, "Sarvam rejected the key. Check SARVAM_API_KEY in .env.") from exc
            if exc.code == 402:
                raise SpeechError(503, "The speech service account has no credits left. Please type the report for now.") from exc
            if exc.code == 429:
                raise SpeechError(429, "Speech service is busy. Wait a moment and try again.") from exc
            last = SpeechError(502, f"Speech-to-text failed (HTTP {exc.code}).")
            continue  # try the older model name
        except (URLError, TimeoutError) as exc:
            raise SpeechError(502, "Could not reach the speech service. Check the internet connection, or type the report.") from exc
        except ValueError as exc:
            raise SpeechError(502, "Speech service returned an invalid response.") from exc
        return {"transcript": str(result.get("transcript") or "").strip(),
                "languageCode": str(result.get("language_code") or language)}
    raise last or SpeechError(502, "Speech-to-text failed.")
