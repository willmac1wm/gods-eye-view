"""audio_hygiene.py — transcript hygiene for the dispatch audio archive.

Lessons implemented from the legacy pipeline's hard-won transcript stack
(see docs/AUDIO-ARCHIVE.md), with one deliberate improvement over it:
**nothing is ever discarded silently.** The archive stores the raw
Whisper output AND the cleaned transcript side by side, plus a
per-record list of every filter/fix action taken and why
(`hygiene_json` on the record). The old system overwrote meaning with
regex and kept a flat decorative confidence constant; this module does
neither — confidence comes from the engine's real per-segment signals
(app/audio_archive.py stores them), and cleanup is additive metadata,
never a rewrite of the only copy.

What lives here (pure stdlib, no network, no model):

  * the hallucination / garbage filters applied per segment
    (no-speech probability, known hallucination phrases, prompt echo,
    repetition loops, non-ASCII garbage);
  * the phonetic-fix table loader — the table itself is DATA, in
    `phonetic_fixes.json` next to this module, so a human can extend
    it without touching code;
  * sensitive-call flagging (medical / juvenile / domestic regexes) —
    a flag on the record only, mirroring the old pipeline's gating;
  * the Whisper prompt vocabulary: PLACE_NAMES + UNIT_DESIGNATORS and
    the INCIDENT_KEYWORDS blocklist that must never appear in a prompt
    (prompt discipline: on dead air Whisper echoes its prompt, and a
    prompt containing incident words manufactures fake incidents).
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# Thresholds (the legacy pipeline's values, kept because they were earned)
# ---------------------------------------------------------------------------
#: Segments the engine itself believes are not speech are dropped.
NO_SPEECH_DROP = 0.8
#: unique/total word ratio below this (on a long enough segment) is a
#: Whisper repetition loop, not speech.
REPETITION_MIN_RATIO = 0.35
REPETITION_MIN_WORDS = 8
#: Share of garbage characters above this marks a segment as decode junk.
GARBAGE_MAX_RATIO = 0.25
#: Token overlap with the initial prompt at/above this is a prompt echo.
PROMPT_ECHO_MIN_RATIO = 0.8
PROMPT_ECHO_MIN_TOKENS = 4

#: Phrases Whisper manufactures on dead air / silence. Matched against a
#: segment's normalized text (lowercase, punctuation stripped): an exact
#: match, or the phrase making up the whole segment, drops the segment.
HALLUCINATION_PHRASES: tuple[str, ...] = (
    "thank you for watching",
    "thanks for watching",
    "thank you for listening",
    "thanks for listening",
    "please subscribe",
    "subscribe to my channel",
    "like and subscribe",
    "see you in the next video",
    "you",
)

#: Non-ASCII characters that are legitimate in transcripts (typography),
#: so they do not count toward the garbage ratio.
_ALLOWED_NON_ASCII = frozenset("—–‘’“”…°•·")


def _normalize(text: str) -> str:
    """Lowercase, punctuation -> space, collapse whitespace."""
    t = re.sub(r"[^a-z0-9 ]+", " ", (text or "").lower())
    return re.sub(r"\s+", " ", t).strip()


# ---------------------------------------------------------------------------
# Phonetic-fix table (data file, human-extensible)
# ---------------------------------------------------------------------------
_FIXES_FILE = Path(__file__).resolve().parent / "phonetic_fixes.json"
_fixes_cache: list[tuple[re.Pattern[str], str]] | None = None


def load_phonetic_fixes() -> list[tuple[re.Pattern[str], str]]:
    """Compiled (pattern, replacement) pairs from phonetic_fixes.json."""
    global _fixes_cache
    if _fixes_cache is not None:
        return _fixes_cache
    compiled: list[tuple[re.Pattern[str], str]] = []
    try:
        data = json.loads(_FIXES_FILE.read_text(encoding="utf-8"))
        for entry in data.get("fixes", []):
            match = entry.get("match")
            fix = entry.get("fix")
            if not match or fix is None:
                continue
            if entry.get("regex"):
                pattern = re.compile(match, re.I)
            else:
                pattern = re.compile(r"\b" + re.escape(match) + r"\b", re.I)
            compiled.append((pattern, fix))
    except (OSError, ValueError):
        compiled = []
    _fixes_cache = compiled
    return compiled


def apply_phonetic_fixes(text: str) -> tuple[str, list[dict[str, Any]]]:
    """Apply the fix table; returns (fixed_text, fix actions taken)."""
    actions: list[dict[str, Any]] = []
    out = text or ""
    for pattern, replacement in load_phonetic_fixes():
        def _sub(m: re.Match[str], _repl: str = replacement) -> str:
            expanded = m.expand(_repl)
            actions.append(
                {"type": "phonetic_fix", "from": m.group(0), "to": expanded}
            )
            return expanded

        out = pattern.sub(_sub, out)
    return out, actions


# ---------------------------------------------------------------------------
# Segment hygiene
# ---------------------------------------------------------------------------
def _word_ratio(text: str) -> tuple[int, float]:
    words = _normalize(text).split()
    if not words:
        return 0, 1.0
    return len(words), len(set(words)) / len(words)


def _garbage_ratio(text: str) -> float:
    if not text:
        return 0.0
    bad = sum(
        1
        for ch in text
        if not (32 <= ord(ch) <= 126 or ch in _ALLOWED_NON_ASCII)
    )
    return bad / len(text)


def _is_hallucination(norm_text: str) -> str | None:
    for phrase in HALLUCINATION_PHRASES:
        if norm_text == phrase:
            return phrase
    return None


def _is_prompt_echo(norm_text: str, prompt_tokens: frozenset[str]) -> bool:
    tokens = norm_text.split()
    if len(set(tokens)) < PROMPT_ECHO_MIN_TOKENS:
        return False
    overlap = sum(1 for t in set(tokens) if t in prompt_tokens)
    return overlap / len(set(tokens)) >= PROMPT_ECHO_MIN_RATIO


def clean_segments(
    segments: list[dict[str, Any]],
    *,
    prompt: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Filter + fix raw Whisper segments.

    Returns (kept_segments, actions). Kept segments keep their engine
    fields (start_s / end_s / avg_logprob / no_speech_prob) with the
    phonetic fixes applied to their text. Every drop and every fix is
    an action dict — the caller stores them on the record so the raw
    transcript can always be reconciled against the cleaned one.
    """
    prompt_tokens = (
        frozenset(_normalize(prompt).split()) if prompt else frozenset()
    )
    kept: list[dict[str, Any]] = []
    actions: list[dict[str, Any]] = []
    seen_norm: set[str] = set()
    for idx, seg in enumerate(segments or []):
        text = (seg.get("text") or "").strip()
        norm = _normalize(text)

        def _drop(reason: str, **extra: Any) -> None:
            actions.append(
                {
                    "type": "drop_segment",
                    "reason": reason,
                    "segment_index": idx,
                    "text": text[:120],
                    **extra,
                }
            )

        nsp = seg.get("no_speech_prob")
        if isinstance(nsp, (int, float)) and nsp > NO_SPEECH_DROP:
            _drop("no_speech_prob", no_speech_prob=round(float(nsp), 4))
            continue
        phrase = _is_hallucination(norm)
        if phrase:
            _drop("hallucination_phrase", phrase=phrase)
            continue
        if prompt_tokens and _is_prompt_echo(norm, prompt_tokens):
            _drop("prompt_echo")
            continue
        n_words, ratio = _word_ratio(text)
        if n_words >= REPETITION_MIN_WORDS and ratio < REPETITION_MIN_RATIO:
            _drop("repetition_loop", unique_ratio=round(ratio, 3))
            continue
        if norm and norm in seen_norm:
            _drop("repetition_loop", detail="duplicate segment")
            continue
        if len(text) >= 4 and _garbage_ratio(text) > GARBAGE_MAX_RATIO:
            _drop("non_ascii_garbage", garbage_ratio=round(_garbage_ratio(text), 3))
            continue
        fixed, fixes = apply_phonetic_fixes(text)
        for fix in fixes:
            fix["segment_index"] = idx
            actions.append(fix)
        if norm:
            seen_norm.add(norm)
        kept.append({**seg, "text": fixed})
    return kept, actions


def summarize_confidence(segments: list[dict[str, Any]]) -> dict[str, Any]:
    """Real per-record confidence from the engine's own signals.

    The legacy pipeline stored a flat 0.65 on every record regardless of
    quality — decorative, and it made bad transcripts indistinguishable
    from good ones. faster-whisper reports avg_logprob / no_speech_prob
    per segment; this summarizes what the engine actually said. Values
    are None when the transcriber supplied no signals (e.g. the
    AUDIO_WHISPER_CMD path) — absent, never invented.
    """
    segs = segments or []
    logprobs = [
        float(s["avg_logprob"])
        for s in segs
        if isinstance(s.get("avg_logprob"), (int, float))
    ]
    nospeech = [
        float(s["no_speech_prob"])
        for s in segs
        if isinstance(s.get("no_speech_prob"), (int, float))
    ]
    out: dict[str, Any] = {"segments": len(segs)}
    out["mean_avg_logprob"] = (
        round(sum(logprobs) / len(logprobs), 4) if logprobs else None
    )
    out["min_avg_logprob"] = round(min(logprobs), 4) if logprobs else None
    out["mean_no_speech_prob"] = (
        round(sum(nospeech) / len(nospeech), 4) if nospeech else None
    )
    out["max_no_speech_prob"] = round(max(nospeech), 4) if nospeech else None
    return out


# ---------------------------------------------------------------------------
# Sensitive-call flagging (flag only — the old pipeline's gating categories)
# ---------------------------------------------------------------------------
_SENSITIVE_PATTERNS: dict[str, tuple[str, ...]] = {
    "medical": (
        r"chest pain",
        r"cardiac arrest",
        r"difficulty breathing",
        r"shortness of breath",
        r"trouble breathing",
        r"not breathing",
        r"overdose",
        r"unconscious",
        r"unresponsive",
        r"seizure",
        r"heart attack",
        r"severe bleeding",
        r"\bcpr\b",
        r"\bdoa\b",
    ),
    "juvenile": (
        r"\bjuvenile\b",
        r"\binfant\b",
        r"\btoddler\b",
        r"\bchild\b",
        r"\bminor\b",
    ),
    "domestic": (
        r"domestic (violence|dispute|disturbance|incident)",
        r"\bassault\b",
        r"stabbing",
        r"shooting",
        r"gunshot",
        r"sexual assault",
        r"restraining order",
        r"protection order",
    ),
}
_AGE_RE = re.compile(r"(\d{1,3})[- ]year[- ]old", re.I)


def detect_sensitivity(text: str | None) -> dict[str, Any]:
    """Flag medical / juvenile / domestic content in a transcript.

    Returns {"sensitive": bool, "categories": [...], "matched": [...]}.
    This is a flag on the archive record and nothing more — the old
    pipeline used the same categories to keep such calls out of public
    geocoded products; the archive itself keeps the true record and the
    publishing layer decides what may be shown.
    """
    t = text or ""
    categories: list[str] = []
    matched: list[str] = []
    for category, patterns in _SENSITIVE_PATTERNS.items():
        for pat in patterns:
            m = re.search(pat, t, re.I)
            if m:
                if category not in categories:
                    categories.append(category)
                matched.append(m.group(0))
    for m in _AGE_RE.finditer(t):
        if int(m.group(1)) < 18:
            if "juvenile" not in categories:
                categories.append("juvenile")
            matched.append(m.group(0))
    return {
        "sensitive": bool(categories),
        "categories": categories,
        "matched": matched,
    }


# ---------------------------------------------------------------------------
# Whisper prompt discipline
# ---------------------------------------------------------------------------
#: County place names a dispatch transcriber should know. PLACES ONLY —
#: see INCIDENT_KEYWORDS for what must never join this list.
PLACE_NAMES: tuple[str, ...] = (
    "Cape May County, New Jersey",
    "Cape May Court House",
    "Middle Township",
    "Lower Township",
    "Dennis Township",
    "Upper Township",
    "Ocean City",
    "Sea Isle City",
    "Stone Harbor",
    "Avalon",
    "Wildwood",
    "North Wildwood",
    "West Wildwood",
    "Wildwood Crest",
    "Cape May",
    "West Cape May",
    "Cape May Point",
    "Rio Grande",
    "Villas",
    "North Cape May",
    "Del Haven",
    "Woodbine",
    "Marmora",
    "Seaville",
    "Dennisville",
    "Strathmere",
    "Tuckahoe",
    "Dias Creek",
    "Green Creek",
    "Great Egg Harbor Inlet",
    "Hereford Inlet",
    "Townsend Inlet",
    "Corson Inlet",
    "Cape May Inlet",
    "Delaware Bay",
    "Route 9",
    "Route 47",
    "Route 83",
    "Route 109",
    "Route 147",
    "Garden State Parkway",
    "Bayshore Road",
)

#: Unit designators as spoken on county dispatch channels.
UNIT_DESIGNATORS: tuple[str, ...] = (
    "Engine",
    "Ladder",
    "Squad",
    "Medic",
    "Station",
    "Rescue",
    "Marine",
    "Quint",
    "Tower",
    "Ambulance",
    "Chief",
    "Battalion",
)

#: Incident / nature vocabulary. NEVER in a Whisper prompt: on dead air
#: the model echoes its prompt, and a prompt containing these words
#: manufactures fake incidents out of silence (the legacy pipeline
#: learned this the hard way). A test asserts the built prompt is clean.
INCIDENT_KEYWORDS: tuple[str, ...] = (
    "fire",
    "crash",
    "collision",
    "accident",
    "chest pain",
    "medical",
    "entrapment",
    "hazmat",
    "shooting",
    "stabbing",
    "overdose",
    "drowning",
    "capsized",
    "explosion",
    "smoke",
    "alarm",
    "injuries",
    "emergency",
)


def build_prompt() -> str:
    """The Whisper initial prompt: place names + unit designators ONLY.

    Deliberately contains no channel/agency names either — several
    contain incident words ("Fire Rescue") and the prompt's job is to
    teach the model how local names sound, not what calls mean.
    """
    return ", ".join(PLACE_NAMES) + ". " + ", ".join(UNIT_DESIGNATORS) + "."
