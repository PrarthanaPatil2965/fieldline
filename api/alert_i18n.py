"""Alert message templates in English, Hindi and Marathi.

The flood engine fills these templates with parameters (sensor name, level,
rate, ETA, minutes) so every language carries the same facts and the numbers
stay as digits. Nothing here needs the internet: the translations ship with
the app.

NOTE: the Hindi and Marathi wording should be proofread by a native speaker
before the submission.
"""

from __future__ import annotations

import math

LANGS = ("en", "hi", "mr")

GSM7_LIMIT = 160          # characters per English SMS segment
UCS2_LIMIT = 70           # characters per Devanagari (UCS-2) SMS segment

LEVEL_LABELS = {
    "en": {"normal": "NORMAL", "watch": "WATCH", "warning": "WARNING", "danger": "DANGER"},
    "hi": {"normal": "सामान्य", "watch": "निगरानी", "warning": "चेतावनी", "danger": "ख़तरा"},
    "mr": {"normal": "सामान्य", "watch": "नजर", "warning": "सावधानता", "danger": "धोका"},
}

# Each kind has a template per language. Placeholders are filled from the
# parameters of the alert, never from user input.
TEMPLATES: dict[str, dict[str, str]] = {
    "offline": {
        "en": "SENSOR OFFLINE: No data from {name} for {minutes} min. Treat the area as {level} until a team checks it.",
        "hi": "सेंसर ऑफ़लाइन: {name} से {minutes} मिनट से कोई डेटा नहीं मिला। टीम की जाँच तक इस इलाके को {level} मानें।",
        "mr": "सेन्सर ऑफलाइन: {name} कडून {minutes} मिनिटांपासून कोणताहीन माहिती मिळत नाही. पथकाच्या तपासणीपर्यंत या भागाला {level} मानावे.",
    },
    "stuck": {
        "en": "SENSOR CHECK: {name} has read exactly {level_m} m for over {minutes} min. Readings may be wrong; send a team to verify.",
        "hi": "सेंसर जाँच: {name} पिछले {minutes} मिनट से ठीक {level_m} मीटर दिखा रहा है। रीडिंग गलत हो सकती है; जाँच के लिए टीम भेजें।",
        "mr": "सेन्सर तपासणी: {name} गेल्या {minutes} मिनिटांपासून अचूक {level_m} मीटर दाखवत आहे. मापन चुकीचे असू शकते; तपासणीसाठी पथक पाठवा.",
    },
    "recovered": {
        "en": "SENSOR BACK: {name} is reporting again. Latest level {level_m} m.",
        "hi": "सेंसर वापस: {name} फिर से रिपोर्ट कर रहा है। नवीनतम स्तर {level_m} मीटर।",
        "mr": "सेन्सर परत: {name} पुन्हा माहिती देत आहे. नवीनतम पातळी {level_m} मीटर.",
    },
    "spike": {
        "en": "IGNORED: {name} sent a sudden {jump} m jump, likely a sensor glitch. Using smoothed level {level_m} m.",
        "hi": "नज़रअंदाज़: {name} ने अचानक {jump} मीटर की छलांग लगाई, संभवतः सेंसर की गड़बड़ी। सहेता स्तर {level_m} मीटर उपयोग हो रहा है।",
        "mr": "दुर्लक्षित: {name} ने अचानक {jump} मीटर उडी मारली, बहुधा सेन्सरची बिघड. गाळी सहित पातळी {level_m} मीटर वापरत आहे.",
    },
    "danger": {
        "en": "DANGER: River at {name} is {level_m} m, above the danger mark ({danger_m} m). Move to higher ground now.",
        "hi": "ख़तरा: {name} पर नदी का स्तर {level_m} मीटर है, ख़तरे की सीमा ({danger_m} मीटर) से ऊपर। अभी ऊँची जगह जाएँ।",
        "mr": "धोका: {name} येथील नदीची पातळी {level_m} मीटर आहे, धोक्याच्या पातळीपेक्षा ({danger_m} मीटर) वर. आता उंची जागी जा.",
    },
    "warning": {
        "en": "WARNING: River at {name} rising {rate} cm/h. Danger level in about {eta} min. Prepare to evacuate.",
        "hi": "चेतावनी: {name} पर नदी {rate} सेमी/घंटा बढ़ रही है। ख़तरे का स्तर लगभग {eta} मिनट में। निकासी के लिए तैयार रहें।",
        "mr": "सावधानता: {name} येथील नदी {rate} सें.मी./तास वाढत आहे. धोक्याची पातळी सुमारे {eta} मिनिटांत. स्थलांतरासाठी तयार राहा.",
    },
    "warning_level": {
        "en": "WARNING: River at {name} is {level_m} m and rising {rate} cm/h. Prepare to evacuate.",
        "hi": "चेतावनी: {name} पर नदी का स्तर {level_m} मीटर है और {rate} सेमी/घंटा बढ़ रही है। निकासी के लिए तैयार रहें।",
        "mr": "सावधानता: {name} येथील नदीची पातळी {level_m} मीटर आहे आणि {rate} सें.मी./तास वाढत आहे. स्थलांतरासाठी तयार राहा.",
    },
    "watch": {
        "en": "WATCH: River at {name} is {level_m} m and rising {rate} cm/h. Stay alert and keep your phone on.",
        "hi": "निगरानी: {name} पर नदी का स्तर {level_m} मीटर है और {rate} सेमी/घंटा बढ़ रही है। सतर्क रहें और फ़ोन चालू रखें।",
        "mr": "नजर: {name} येथील नदीची पातळी {level_m} मीटर आहे आणि {rate} सें.मी./तास वाढत आहे. सावध राहा आणि फोन चालू ठेवा.",
    },
    "allclear": {
        "en": "ALL CLEAR: River at {name} is back to normal ({level_m} m). Keep following official advice.",
        "hi": "सब ठीक: {name} पर नदी सामान्य स्थिति में लौट आई है ({level_m} मीटर)। आधिकारिक सलाह का पालन करते रहें।",
        "mr": "सर्व सुरक्षित: {name} येथील नदी सामान्य स्थितीत आली आहे ({level_m} मीटर). अधिकृत मार्गदर्शनाचे पालन करत राहा.",
    },
}


def segment_limit(lang: str) -> int:
    """Characters that fit in one SMS segment for this language."""
    return UCS2_LIMIT if lang in ("hi", "mr") else GSM7_LIMIT


def segments_for(text: str, lang: str) -> int:
    limit = segment_limit(lang)
    return max(1, math.ceil(len(text) / limit))


def render(kind: str, lang: str, params: dict[str, object]) -> str:
    """Fill one template. Unknown kinds fall back to the all-clear wording."""
    template = TEMPLATES.get(kind, TEMPLATES["allclear"]).get(lang) or TEMPLATES["allclear"]["en"]
    try:
        return template.format(**params)
    except (KeyError, IndexError, ValueError):
        return template


def render_all(kind: str, params: dict[str, object]) -> dict[str, str]:
    """Every language version of one alert, with the numbers filled in."""
    out: dict[str, str] = {}
    for lang in LANGS:
        local = dict(params)
        level = str(local.get("level") or "")
        if level in LEVEL_LABELS.get(lang, {}):
            local["level"] = LEVEL_LABELS[lang][level]
        out[lang] = render(kind, lang, local)
    if len(out["en"]) > GSM7_LIMIT:  # English must stay inside one GSM-7 message
        out["en"] = out["en"][:GSM7_LIMIT]
    return out
