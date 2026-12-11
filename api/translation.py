"""Small, cached server-side adapter for Sarvam's text translation API."""

from __future__ import annotations

import json
import os
import re
import threading
from collections import OrderedDict
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

LANGUAGES = OrderedDict([
    ("en-IN", "English"), ("as-IN", "অসমীয়া"), ("bn-IN", "বাংলা"),
    ("brx-IN", "बड़ो"), ("doi-IN", "डोगरी"), ("gu-IN", "ગુજરાતી"),
    ("hi-IN", "हिन्दी"), ("kn-IN", "ಕನ್ನಡ"), ("ks-IN", "कॉशुर / کٲشُر"),
    ("kok-IN", "कोंकणी"), ("mai-IN", "मैथिली"), ("ml-IN", "മലയാളം"),
    ("mni-IN", "মেইতেইলোন"), ("mr-IN", "मराठी"), ("ne-IN", "नेपाली"),
    ("od-IN", "ଓଡ଼ିଆ"), ("pa-IN", "ਪੰਜਾਬੀ"), ("sa-IN", "संस्कृतम्"),
    ("sat-IN", "ᱥᱟᱱᱛᱟᱲᱤ"), ("sd-IN", "سنڌي"), ("ta-IN", "தமிழ்"),
    ("te-IN", "తెలుగు"), ("ur-IN", "اردو"),
])

_CACHE: OrderedDict[tuple[str, str], str] = OrderedDict()
_CACHE_LOCK = threading.Lock()
_CACHE_LIMIT = 4000
_MARKER = re.compile(r"\[\[FL_(\d{4})\]\]")
_ENDPOINT = "https://api.sarvam.ai/translate"


class TranslationError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code


def _chunks(texts: list[str]):
    batch: list[str] = []
    size = 0
    for text in texts:
        safe = re.sub(r"\[\[FL_\d{4}\]\]", "", " ".join(text.split())).strip()
        if not safe:
            safe = text.strip()
        # Sarvam Translate accepts up to 2,000 characters; reserve room for IDs.
        if len(safe) > 500:
            raise TranslationError(400, "Interface strings must be 500 characters or fewer")
        extra = len(safe) + 16
        if batch and (size + extra > 1700 or len(batch) >= 30):
            yield batch
            batch, size = [], 0
        batch.append(safe)
        size += extra
    if batch:
        yield batch


def _translate_group(texts: list[str], language: str, api_key: str) -> list[str]:
    marked = "\n".join(f"[[FL_{index:04d}]] {text}" for index, text in enumerate(texts))
    body = json.dumps({
        "input": marked,
        "source_language_code": "en-IN",
        "target_language_code": language,
        "model": "sarvam-translate:v1",
        "mode": "formal",
        "numerals_format": "international",
    }).encode("utf-8")
    request = Request(_ENDPOINT, data=body, headers={
        "Content-Type": "application/json",
        "api-subscription-key": api_key,
    }, method="POST")
    try:
        with urlopen(request, timeout=25) as response:
            result = json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        if exc.code == 402:
            raise TranslationError(503, "Translation is unavailable: the Sarvam account has no credits left. English stays on; alert messages are still shown in हिंदी and मराठी.") from exc
        if exc.code in (401, 403):
            raise TranslationError(503, "Sarvam rejected the key. Check SARVAM_API_KEY in .env, then restart the server.") from exc
        if exc.code == 429:
            raise TranslationError(429, "Sarvam is rate-limiting translations. Wait a moment and retry.") from exc
        raise TranslationError(502, f"Sarvam translation failed (HTTP {exc.code}).") from exc
    except (URLError, TimeoutError, OSError) as exc:
        raise TranslationError(502, "Could not reach Sarvam. Check the server's internet connection and retry.") from exc
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise TranslationError(502, "Sarvam returned an invalid translation response.") from exc

    translated = result.get("translated_text") if isinstance(result, dict) else None
    if not isinstance(translated, str):
        raise TranslationError(502, "Sarvam returned no translated text.")
    markers = list(_MARKER.finditer(translated))
    if len(markers) != len(texts) or [int(match.group(1)) for match in markers] != list(range(len(texts))):
        raise TranslationError(502, "Sarvam changed the interface string markers; please retry this language pack.")
    return [translated[match.end(): markers[index + 1].start() if index + 1 < len(markers) else len(translated)].strip()
            for index, match in enumerate(markers)]


def translate_texts(texts: list[str], target_language: str) -> list[str]:
    """Translate phrases, caching by target language and exact source phrase."""
    if target_language not in LANGUAGES:
        raise TranslationError(400, "Unsupported target language")
    if target_language == "en-IN":
        return texts[:]
    api_key = os.environ.get("SARVAM_API_KEY", "").strip()
    if not api_key:
        raise TranslationError(503, "Add SARVAM_API_KEY to the repository .env file, then restart the server.")

    result: list[str | None] = [None] * len(texts)
    missing: OrderedDict[str, list[int]] = OrderedDict()
    with _CACHE_LOCK:
        for index, text in enumerate(texts):
            source = re.sub(r"\[\[FL_\d{4}\]\]", "", " ".join(text.split())).strip() or text.strip()
            key = (target_language, source)
            if key in _CACHE:
                result[index] = _CACHE[key]
                _CACHE.move_to_end(key)
            else:
                missing.setdefault(source, []).append(index)

    for group in _chunks(list(missing)):
        translations = _translate_group(group, target_language, api_key)
        with _CACHE_LOCK:
            for source, translated in zip(group, translations):
                key = (target_language, source)
                _CACHE[key] = translated
                _CACHE.move_to_end(key)
                while len(_CACHE) > _CACHE_LIMIT:
                    _CACHE.popitem(last=False)
                for index in missing[source]:
                    result[index] = translated
    return [value if value is not None else texts[index] for index, value in enumerate(result)]
