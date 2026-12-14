"""radio_parse.py — free-form radio-transcript extractor for the archive.

dispatch_parse.py reads the typed Fire Wire shorthand ("ST 70 71 CM
..MVC"). Real receiver transcripts are spoken sentences instead:

    "County Dispatch to Station 51. Engine 51, respond to 412 Bayshore
     Road, Middle Township for a reported brush fire. Time out 2005."

The legacy pipeline classified/extracted EVERY transcript it stored;
the typed grammar returns None for sentences like the above, which left
the archive's parsed_json empty for all radio traffic. This module is
the fallback extractor: units, location/address, town, nature, time-out
— pulled with patterns in the same spirit as the typed grammar (reuse
its qualifier / call-type / severity tables rather than forking them).

Guardrails mirror dispatch_parse: station/unit numbers are copied
exactly and never inferred; a town is reported only when a known town
name is actually spoken; when the shape is not a dispatch, return None
— do not guess. Pure stdlib, never raises.
"""
from __future__ import annotations

import re
from typing import Any

from app import audio_hygiene, dispatch_parse

# Spoken town / village names (longest match wins). Base set is the
# typed grammar's alias table values; the rest are villages and shore
# towns dispatchers say in full.
_SPOKEN_TOWNS: tuple[str, ...] = tuple(
    dict.fromkeys(
        [
            *dispatch_parse.TOWN_ALIASES.values(),
            "Stone Harbor",
            "Avalon",
            "Rio Grande",
            "Villas",
            "North Cape May",
            "Del Haven",
            "Erma",
            "Burleigh",
            "Whitesboro",
            "Goshen",
            "Dias Creek",
            "Green Creek",
            "Beesley's Point",
            "Beesleys Point",
        ]
    )
)

_RADIO_UNIT_KIND: dict[str, str] = {
    "engine": "engine",
    "ladder": "ladder",
    "squad": "squad",
    "medic": "medic",
    "station": "station",
    "rescue": "rescue",
    "ambulance": "ambulance",
    "marine": "marine",
    "quint": "quint",
    "tower": "tower",
    "chief": "chief",
    "battalion": "battalion",
    "brush": "brush",
    "tanker": "tanker",
}
_UNIT_RE = re.compile(
    r"\b(Engine|Ladder|Squad|Medic|Station|Rescue|Ambulance|Marine|Quint|"
    r"Tower|Chief|Battalion|Brush|Tanker)\s+(\d+)\b",
    re.I,
)
_TIME_OUT_RE = re.compile(r"\btime\s?out\s+(\d{3,4})\b", re.I)
_RESPOND_RE = re.compile(r"\brespond to\b", re.I)
_NATURE_SPLIT_RE = re.compile(r",?\s+for\s+(?:a\s+|an\s+|the\s+)?", re.I)
_WATER_RE = re.compile(
    r"capsized|vessel|persons? in the water|water rescue|boat (fire|sinking)|"
    r"distress call",
    re.I,
)


def _units(text: str) -> list[dict[str, Any]]:
    units: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for m in _UNIT_RE.finditer(text):
        kind = _RADIO_UNIT_KIND[m.group(1).lower()]
        number = m.group(2)
        if (kind, number) in seen:
            continue
        seen.add((kind, number))
        units.append(
            {"type": kind, "number": number, "raw": f"{m.group(1).title()} {number}"}
        )
    return units


def _town_in(location_part: str) -> tuple[str | None, str]:
    """Longest known town name spoken in the location span.

    Returns (town, address_part) — the address is what was spoken before
    the town name (a trailing ',' or ' in' is punctuation, not address).
    """
    best: tuple[int, int, str] | None = None  # (start, length, town)
    for town in _SPOKEN_TOWNS:
        m = re.search(r"\b" + re.escape(town) + r"\b", location_part, re.I)
        if m and (best is None or len(town) > best[1]):
            best = (m.start(), len(town), town)
    if best is None:
        return None, location_part
    start, _length, town = best
    address = location_part[:start].rstrip(" ,")
    address = re.sub(r"\s+in$", "", address).rstrip(" ,")
    return town, address


def _call_type(nature: str, full_text: str) -> str:
    low = nature.lower()
    if _WATER_RE.search(nature):
        return "water_rescue"
    if "brush fire" in low:
        return "brush_fire"
    mapped = dispatch_parse._call_type(nature, [])
    if mapped != "other":
        return mapped
    # Spoken medical natures ("72-year-old male with chest pain") carry
    # no 'ems'/'medical' keyword for the typed table; the sensitivity
    # categories know them when they see them.
    if "medical" in audio_hygiene.detect_sensitivity(nature)["categories"]:
        return "ems"
    if "medical" in audio_hygiene.detect_sensitivity(full_text)["categories"]:
        return "ems"
    return "other"


def _severity(call_type: str, qualifiers: list[str]) -> str:
    if call_type == "water_rescue":
        return "high"
    if call_type == "brush_fire":
        return "moderate"
    return dispatch_parse._severity(call_type, qualifiers)


def parse_radio_transcript(text: str) -> dict[str, Any] | None:
    """Extract units / location / town / nature from a spoken dispatch.

    Returns the same shape as dispatch_parse.parse_dispatch (plus
    `address`, `time_out` and `extractor`), or None when the text is
    not recognizably a dispatch. Never raises.
    """
    t = re.sub(r"\s+", " ", (text or "").strip())
    if not t:
        return None
    time_out: str | None = None
    m_to = _TIME_OUT_RE.search(t)
    if m_to:
        time_out = m_to.group(1)
        t = _TIME_OUT_RE.sub("", t).strip()
    m = _RESPOND_RE.search(t)
    if not m:
        return None
    units = _units(t)
    if not units:
        return None
    span = t[m.end():].strip()
    # The dispatch sentence ends at the first full stop; anything after
    # is narrative ("Smoke showing from the roof.") the qualifier table
    # still reads from the full text below.
    span = span.split(".")[0].strip()
    parts = _NATURE_SPLIT_RE.split(span, maxsplit=1)
    location_part = parts[0].strip().strip(",")
    location_part = re.sub(r"^the\s+", "", location_part, flags=re.I)
    nature = parts[1].strip().rstrip(".") if len(parts) > 1 else ""
    if not location_part and not nature:
        return None
    town, address = _town_in(location_part)
    quals = dispatch_parse._qualifiers(t)
    call_type = _call_type(nature, t)
    return {
        "is_incident": True,
        "is_status_update": False,
        "units": units,
        "town": town,
        "town_raw": town,
        "location": location_part,
        "address": address or location_part,
        "intersection": "/" in location_part or " and " in address.lower(),
        "call_type_raw": nature,
        "call_type": call_type,
        "qualifiers": quals,
        "mutual_aid_out_of_county": False,
        "severity": _severity(call_type, quals),
        "source_kind": "radio_transcript",
        "extractor": "radio_parse",
        "time_out": time_out,
        "raw": text,
    }
