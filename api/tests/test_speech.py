from __future__ import annotations

import io
import json
import os
import struct
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from api import speech


def wav(samples: int = 1600) -> bytes:
    data = b"\x00\x00" * samples
    return (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16)
            + b"data" + struct.pack("<I", len(data)) + data)


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class SpeechToText(unittest.TestCase):
    def test_rejects_non_wav_and_oversized_audio(self):
        with self.assertRaises(speech.SpeechError) as bad:
            speech.transcribe(b"not audio")
        self.assertEqual(bad.exception.status_code, 400)
        with self.assertRaises(speech.SpeechError) as big:
            speech.transcribe(wav(speech.MAX_AUDIO_BYTES))
        self.assertEqual(big.exception.status_code, 413)

    def test_missing_key_is_a_clear_503(self):
        with patch.dict(os.environ, {"SARVAM_API_KEY": ""}):
            with self.assertRaises(speech.SpeechError) as err:
                speech.transcribe(wav())
        self.assertEqual(err.exception.status_code, 503)
        self.assertIn("SARVAM_API_KEY", str(err.exception))

    def test_success_sends_multipart_wav_with_key_server_side(self):
        seen = {}

        def fake_urlopen(request, timeout):
            seen["headers"] = dict(request.header_items())
            seen["body"] = request.data
            return FakeResponse(json.dumps({"transcript": " Water rising near the ghat ", "language_code": "en-IN"}).encode())

        with patch.dict(os.environ, {"SARVAM_API_KEY": "test-key"}), patch.object(speech, "urlopen", fake_urlopen):
            result = speech.transcribe(wav(), "hi-IN")
        self.assertEqual(result, {"transcript": "Water rising near the ghat", "languageCode": "en-IN"})
        self.assertEqual(seen["headers"]["Api-subscription-key"], "test-key")
        self.assertIn(b'name="language_code"\r\n\r\nhi-IN', seen["body"])
        self.assertIn(b"RIFF", seen["body"])

    def test_no_credits_maps_to_friendly_message(self):
        def fake_urlopen(request, timeout):
            raise HTTPError(request.full_url, 402, "Payment Required", {}, io.BytesIO(b"{}"))

        with patch.dict(os.environ, {"SARVAM_API_KEY": "test-key"}), patch.object(speech, "urlopen", fake_urlopen):
            with self.assertRaises(speech.SpeechError) as err:
                speech.transcribe(wav())
        self.assertEqual(err.exception.status_code, 503)
        self.assertIn("no credits", str(err.exception))

    def test_unknown_language_falls_back_to_auto_detect(self):
        captured = {}

        def fake_urlopen(request, timeout):
            captured["body"] = request.data
            return FakeResponse(b'{"transcript":"ok"}')

        with patch.dict(os.environ, {"SARVAM_API_KEY": "k"}), patch.object(speech, "urlopen", fake_urlopen):
            speech.transcribe(wav(), "xx-YY")
        self.assertIn(b'name="language_code"\r\n\r\nunknown', captured["body"])


if __name__ == "__main__":
    unittest.main()
