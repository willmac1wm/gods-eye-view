"""Dispatch audio archive, round two (app/audio_hygiene.py,
app/radio_parse.py, and the audio_archive upgrades). Fully offline.

Covers the lessons implemented from the legacy pipeline, improved:
raw + cleaned transcripts stored side by side with every hygiene
action logged; the phonetic-fix table as data; prompt discipline
(no incident keywords in the Whisper prompt, asserted); real
per-segment confidence (never the legacy flat 0.65); the radio
transcript extractor filling parsed_json for spoken dispatches;
sensitive-call flagging; bounded-backoff transcription retry with
backfill escalation; per-channel heartbeat + silence states for an
external watchdog; per-call clip slicing with padding; and the
30 s window offset math for long recordings.
"""
import math
import struct
import sys
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import audio_archive, audio_hygiene, radio_parse  # noqa: E402

T0 = 1797200000000  # fixed archive instant (ms epoch)

SCRIPT_1001 = (
    "County Dispatch to Station 51, Engine 51. Respond to 412 Bayshore "
    "Road, Middle Township, for a reported brush fire. Flames visible "
    "behind the residence, caller reporting from the roadway. "
    "Time out 2005."
)
SCRIPT_1002 = (
    "County Dispatch to Squad 72, Medic 13. Respond to 88 West Main "
    "Street, Cape May Court House, for a seventy-two year old male "
    "with chest pain. ALS response. Time out 2011."
)
SCRIPT_1003 = (
    "County Dispatch to Ocean City Fire Rescue, Marine 1. Respond to "
    "the Great Egg Harbor Inlet for a capsized vessel, two persons in "
    "the water. Coast Guard has been notified. Time out 2019."
)


def _point_archive_at_tmp(monkeypatch, tmp_path):
    monkeypatch.setattr(audio_archive, "DB_FILE", tmp_path / "audio_archive.db")
    monkeypatch.setattr(audio_archive, "ARCHIVE_DIR", tmp_path / "archive")
    monkeypatch.setattr(audio_archive, "INGEST_DIR", tmp_path / "ingest")


def _fake(text, segments=None):
    def fake(path):
        return {
            "text": text,
            "segments": segments
            if segments is not None
            else [{"start_s": 0.0, "end_s": 4.2, "text": text}],
            "language": "en",
            "model": "fake-whisper:test",
        }

    return fake


def _write_audio(tmp_path, name="call.mp3", payload=b"FAKE-MP3-BYTES-0123456789"):
    p = tmp_path / name
    p.write_bytes(payload)
    return p


# ---------------------------------------------------------------------------
# Hygiene: phonetic fixes, raw preserved, actions logged
# ---------------------------------------------------------------------------
def test_phonetic_fixes_applied_logged_and_raw_preserved(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    garbled = (
        "County Dispatch to Ocean City Fire Rescue, Marine 1. Respond to "
        "the Grade 8 Harbor Inlet for a cat-sized vessel, two persons in "
        "the water."
    )
    seg2 = "Caller reports it is visible from real grand."
    monkeypatch.setattr(
        audio_archive,
        "transcribe_file",
        _fake(
            garbled + " " + seg2,
            segments=[
                {"start_s": 0.0, "end_s": 5.0, "text": garbled},
                {"start_s": 5.0, "end_s": 8.0, "text": seg2},
            ],
        ),
    )
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="ocean-city-fire",
        started_at_ms=T0, source="test",
    )
    # Raw is the record, verbatim.
    assert rec["transcript_raw"] == garbled + " " + seg2
    # Cleaned carries the fixes.
    assert "Great Egg Harbor Inlet" in rec["transcript"]
    assert "capsized vessel" in rec["transcript"]
    assert "Rio Grande" in rec["transcript"]
    assert "cat-sized" not in rec["transcript"]
    # Every fix is logged on the record with what changed.
    fixes = [a for a in rec["hygiene"] if a["type"] == "phonetic_fix"]
    pairs = {(a["from"].lower(), a["to"]) for a in fixes}
    assert ("grade 8 harbor", "Great Egg Harbor") in pairs
    assert ("cat-sized vessel", "capsized vessel") in pairs
    assert ("real grand", "Rio Grande") in pairs
    # The data table itself: legacy entries + the GSP pattern.
    fixed, actions = audio_hygiene.apply_phonetic_fixes(
        "quinn 72 responding, GSP MP 13.5, ralph 9 side"
    )
    assert "Quint 72" in fixed and "GSP milepost 13.5" in fixed
    assert "Route 9" in fixed and len(actions) == 3


def test_hallucination_phrase_segment_dropped_not_silent(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    real = "Engine 26 respond to Washington Avenue for a structure fire."
    halluc = "Thank you for watching."
    monkeypatch.setattr(
        audio_archive,
        "transcribe_file",
        _fake(
            real + " " + halluc,
            segments=[
                {"start_s": 0.0, "end_s": 4.0, "text": real},
                {"start_s": 4.0, "end_s": 6.0, "text": halluc},
            ],
        ),
    )
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="county-public-safety",
        started_at_ms=T0, source="test",
    )
    assert rec["transcript"] == real
    assert "watching" in rec["transcript_raw"]  # raw kept, nothing silent
    drops = [a for a in rec["hygiene"] if a["type"] == "drop_segment"]
    assert len(drops) == 1 and drops[0]["reason"] == "hallucination_phrase"


def test_prompt_echo_segment_dropped(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    prompt = audio_archive.build_whisper_prompt()
    real = "Squad 26 respond to Route 9 for a motor vehicle crash."
    monkeypatch.setattr(
        audio_archive,
        "transcribe_file",
        _fake(
            prompt + " " + real,
            segments=[
                {"start_s": 0.0, "end_s": 9.0, "text": prompt},
                {"start_s": 9.0, "end_s": 13.0, "text": real},
            ],
        ),
    )
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="county-public-safety",
        started_at_ms=T0, source="test",
    )
    assert rec["transcript"] == real
    drops = [a for a in rec["hygiene"] if a["type"] == "drop_segment"]
    assert len(drops) == 1 and drops[0]["reason"] == "prompt_echo"


def test_repetition_and_garbage_segments_dropped(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    real = "Ladder 26 on location, smoke showing."
    loop = " ".join(["mayday"] * 10)
    garbage = "Ω≈ç√∫˜µ≤≥÷åß∂ƒ©˙∆˚¬"
    monkeypatch.setattr(
        audio_archive,
        "transcribe_file",
        _fake(
            f"{real} {loop} {garbage}",
            segments=[
                {"start_s": 0.0, "end_s": 3.0, "text": real},
                {"start_s": 3.0, "end_s": 6.0, "text": loop},
                {"start_s": 6.0, "end_s": 8.0, "text": garbage},
            ],
        ),
    )
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="county-public-safety",
        started_at_ms=T0, source="test",
    )
    assert rec["transcript"] == real
    reasons = {
        a["reason"] for a in rec["hygiene"] if a["type"] == "drop_segment"
    }
    assert reasons == {"repetition_loop", "non_ascii_garbage"}


def test_no_speech_drop_and_real_confidence(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    segs = [
        {
            "start_s": 0.0, "end_s": 3.0, "text": "Engine 26 responding.",
            "avg_logprob": -0.25, "no_speech_prob": 0.02,
        },
        {
            "start_s": 3.0, "end_s": 5.0, "text": "zzzz",
            "avg_logprob": -1.9, "no_speech_prob": 0.97,
        },
    ]
    monkeypatch.setattr(
        audio_archive, "transcribe_file",
        _fake("Engine 26 responding. zzzz", segments=segs),
    )
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="county-public-safety",
        started_at_ms=T0, source="test",
    )
    assert rec["transcript"] == "Engine 26 responding."
    drops = [a for a in rec["hygiene"] if a["type"] == "drop_segment"]
    assert len(drops) == 1 and drops[0]["reason"] == "no_speech_prob"
    # Confidence is the engine's real summary over BOTH raw segments —
    # present, exact, and not the legacy flat 0.65.
    conf = rec["confidence"]
    assert conf["mean_avg_logprob"] == -1.075
    assert conf["max_no_speech_prob"] == 0.97
    assert conf["mean_avg_logprob"] != 0.65
    # Kept segments carry their own signals through to the record.
    assert rec["segments"][0]["avg_logprob"] == -0.25
    # And it varies per record (a second call, a different signal).
    segs2 = [
        {
            "start_s": 0.0, "end_s": 3.0, "text": "Squad 26 responding.",
            "avg_logprob": -0.5, "no_speech_prob": 0.01,
        }
    ]
    monkeypatch.setattr(
        audio_archive, "transcribe_file",
        _fake("Squad 26 responding.", segments=segs2),
    )
    rec2 = audio_archive.ingest_file(
        _write_audio(tmp_path, "b.mp3", b"BBBB"), channel_id="middle-twp-ems",
        started_at_ms=T0 + 1000, source="test",
    )
    assert rec2["confidence"]["mean_avg_logprob"] == -0.5
    assert rec2["confidence"]["mean_avg_logprob"] != conf["mean_avg_logprob"]


# ---------------------------------------------------------------------------
# Prompt discipline
# ---------------------------------------------------------------------------
def test_prompt_discipline_no_incident_keywords():
    prompt = audio_archive.build_whisper_prompt()
    # It teaches the model how local names and units sound...
    assert "Cape May Court House" in prompt
    assert "Rio Grande" in prompt
    assert "Great Egg Harbor Inlet" in prompt
    assert "Engine" in prompt and "Quint" in prompt
    # ...and contains NO incident/nature vocabulary, ever: on dead air
    # Whisper echoes its prompt, and incident words in it manufacture
    # fake incidents out of silence.
    low = prompt.lower()
    for kw in audio_hygiene.INCIDENT_KEYWORDS:
        assert kw not in low, f"incident keyword in prompt: {kw}"


# ---------------------------------------------------------------------------
# Radio extractor: the fixture calls come back populated
# ---------------------------------------------------------------------------
def test_radio_extractor_fixture_calls():
    p1 = radio_parse.parse_radio_transcript(SCRIPT_1001)
    assert p1 is not None and p1["extractor"] == "radio_parse"
    assert {(u["type"], u["number"]) for u in p1["units"]} == {
        ("station", "51"), ("engine", "51"),
    }
    assert p1["address"] == "412 Bayshore Road"
    assert p1["town"] == "Middle Township"
    assert p1["call_type"] == "brush_fire"
    assert p1["time_out"] == "2005"

    p2 = radio_parse.parse_radio_transcript(SCRIPT_1002)
    assert {(u["type"], u["number"]) for u in p2["units"]} == {
        ("squad", "72"), ("medic", "13"),
    }
    assert p2["address"] == "88 West Main Street"
    assert p2["town"] == "Cape May Court House"
    assert p2["call_type"] == "ems"

    p3 = radio_parse.parse_radio_transcript(SCRIPT_1003)
    assert {(u["type"], u["number"]) for u in p3["units"]} == {("marine", "1")}
    assert p3["address"] == "Great Egg Harbor Inlet"
    assert p3["call_type"] == "water_rescue"
    assert p3["severity"] == "high"

    # Not a dispatch -> None, never a guess.
    assert radio_parse.parse_radio_transcript("The weather is nice today.") is None
    assert radio_parse.parse_radio_transcript("") is None


def test_ingest_populates_parsed_and_sensitivity(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake(SCRIPT_1002))
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="county-public-safety",
        started_at_ms=T0, source="test",
    )
    # parsed_json is populated for spoken radio traffic (was always
    # None before the extractor existed).
    assert rec["parsed"] is not None
    assert rec["parsed"]["call_type"] == "ems"
    assert rec["parsed"]["address"] == "88 West Main Street"
    # The chest-pain call carries the sensitivity flag (flag only).
    assert rec["sensitive"] is True
    assert "medical" in rec["sensitivity"]["categories"]
    # A brush fire is not sensitive.
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake(SCRIPT_1001))
    rec2 = audio_archive.ingest_file(
        _write_audio(tmp_path, "b.mp3", b"BBBB"), channel_id="middle-twp-fire",
        started_at_ms=T0 + 1000, source="test",
    )
    assert rec2["sensitive"] is False
    assert rec2["parsed"]["call_type"] == "brush_fire"


# ---------------------------------------------------------------------------
# Retry: bounded backoff, backfill escalation, due-only automatic retry
# ---------------------------------------------------------------------------
def test_retry_backoff_policy_and_backfill_escalation(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    # The policy itself: 60 s, 120 s, then the budget is spent.
    assert audio_archive.retry_delay_s(1) == 60
    assert audio_archive.retry_delay_s(2) == 120
    assert audio_archive.retry_delay_s(3) is None
    assert audio_archive.retry_delay_s(9) is None

    calls = {"n": 0}

    def flaky(path):
        calls["n"] += 1
        if calls["n"] < 3:
            return None
        return _fake(SCRIPT_1001)(path)

    monkeypatch.setattr(audio_archive, "transcribe_file", flaky)
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="middle-twp-fire",
        started_at_ms=T0, source="test",
    )
    # Attempt 1 failed at ingest: archived (never lost), booked, due later.
    assert rec["status"] == "archived"
    got = audio_archive.get_segment(rec["id"])
    assert got["transcribe_attempts"] == 1 and got["next_retry_ms"] is not None
    # Backfill is the escalation: it ignores the schedule. Attempt 2 fails.
    assert audio_archive.backfill_transcripts() == 0
    assert audio_archive.get_segment(rec["id"])["transcribe_attempts"] == 2
    # Attempt 3 succeeds.
    assert audio_archive.backfill_transcripts() == 1
    got = audio_archive.get_segment(rec["id"])
    assert got["status"] == "transcribed" and got["next_retry_ms"] is None


def test_retry_due_respects_schedule(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", lambda path: None)
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="county-public-safety",
        started_at_ms=T0, source="test",
    )
    assert rec["status"] == "archived"
    # Not yet due -> the automatic path leaves it alone.
    assert audio_archive.retry_due_transcripts() == 0
    # Make it due; a working transcriber now picks it up automatically.
    with audio_archive.open_db() as con:
        con.execute(
            "UPDATE audio_segments SET next_retry_ms = 0 WHERE id = ?",
            (rec["id"],),
        )
        con.commit()
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake(SCRIPT_1001))
    assert audio_archive.retry_due_transcripts() == 1
    assert audio_archive.get_segment(rec["id"])["status"] == "transcribed"


# ---------------------------------------------------------------------------
# Heartbeat + silence states (the watchdog contract)
# ---------------------------------------------------------------------------
def test_heartbeat_and_silence_states(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake(SCRIPT_1001))
    monkeypatch.setenv("AUDIO_SILENCE_THRESHOLD_S", "86400")
    audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="middle-twp-fire",
        started_at_ms=T0, source="test",
    )
    st = audio_archive.status()
    chans = {c["channel_id"]: c for c in st["channels"]}
    hb = chans["middle-twp-fire"]["heartbeat"]
    assert hb["last_audio_ms"] == T0 and hb["last_decoded_ms"] == T0
    assert hb["silence_state"] == "ok" and hb["silence_threshold_s"] == 86400
    assert st["watchdog"]["silent_channels"] == []
    # Encrypted and never-heard channels state their truth, not coverage.
    assert chans["njsp-troop-c"]["heartbeat"]["silence_state"] == "encrypted"
    assert (
        chans["rio-grande-fire"]["heartbeat"]["silence_state"]
        == "waiting_on_receiver"
    )
    # Threshold 0: the same history is now silence, and the watchdog
    # block names the channel — the alarm the old pipeline never raised.
    monkeypatch.setenv("AUDIO_SILENCE_THRESHOLD_S", "0")
    st2 = audio_archive.status()
    chans2 = {c["channel_id"]: c for c in st2["channels"]}
    assert chans2["middle-twp-fire"]["heartbeat"]["silence_state"] == "silent"
    assert chans2["middle-twp-fire"]["heartbeat"]["silent_for_s"] > 0
    assert "middle-twp-fire" in st2["watchdog"]["silent_channels"]


# ---------------------------------------------------------------------------
# Clips + window offset math
# ---------------------------------------------------------------------------
def test_clip_slicing_with_padding(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    src = tmp_path / "tone.wav"
    with wave.open(str(src), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        frames = b"".join(
            struct.pack("<h", int(6000 * math.sin(2 * math.pi * 440 * i / 16000)))
            for i in range(16000 * 20)
        )
        w.writeframes(frames)
    rec = audio_archive.ingest_file(
        src, channel_id="county-public-safety", started_at_ms=T0,
        source="test", transcribe=False,
    )
    # [5, 8] + 2 s pre-roll + 4 s tail = [3, 12] = 9 s of audio.
    clip = audio_archive.make_clip(rec["id"], 5.0, 8.0)
    assert clip is not None and clip.exists()
    dur = audio_archive._probe_duration_s(clip)
    assert dur is not None and abs(dur - 9.0) < 0.35
    # Padding clamps at the recording's edges: [0.5, 19.5] -> [0, 20].
    clip2 = audio_archive.make_clip(rec["id"], 0.5, 19.5)
    dur2 = audio_archive._probe_duration_s(clip2)
    assert dur2 is not None and abs(dur2 - 20.0) < 0.35
    # Bad requests are refused, not guessed.
    assert audio_archive.make_clip(9999, 0.0, 1.0) is None
    assert audio_archive.make_clip(rec["id"], 8.0, 5.0) is None


def test_window_merge_offsets():
    windows = [
        (0.0, [{"start_s": 1.0, "end_s": 2.0, "text": "first"}]),
        (30.0, [{"start_s": 0.5, "end_s": 2.5, "text": "second"}]),
        (60.0, [{"start_s": 3.0, "end_s": 4.0, "text": "third"}]),
    ]
    merged = audio_archive._merge_window_segments(windows)
    assert [m["text"] for m in merged] == ["first", "second", "third"]
    # True start = block start + segment offset within its window.
    assert merged[1]["start_s"] == 30.5 and merged[1]["end_s"] == 32.5
    assert merged[2]["start_s"] == 63.0
