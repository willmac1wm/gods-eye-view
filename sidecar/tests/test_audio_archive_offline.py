"""Dispatch audio archive (app/audio_archive.py). Fully offline.

A fake transcriber stands in for local Whisper, so no model, no network
and no receiver are involved; the live archive is never touched (all
paths point into tmp_path). Covers: ingest -> transcribe -> parse ->
store, FTS transcript search, time/channel/agency filters, idempotent
re-ingest, the receiver drop-folder scan (filename + JSON sidecar
metadata), the honest waiting_on_receiver status, the encrypted-channel
coverage note, and that audio bytes round-trip byte-for-byte.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import audio_archive  # noqa: E402

T0 = 1797200000000  # fixed archive instant (ms epoch)
HOUR = 3600 * 1000

FIRE_TEXT = (
    "County dispatch, Engine 26 respond to Washington Avenue in Cape May "
    "Court House for a structure fire, smoke showing."
)
EMS_TEXT = "Squad 26 respond to Route 9 for a motor vehicle crash with injuries."


def _fake_transcriber(text):
    def fake(path):
        return {
            "text": text,
            "segments": [{"start_s": 0.0, "end_s": 4.2, "text": text}],
            "language": "en",
            "model": "fake-whisper:test",
        }

    return fake


def _point_archive_at_tmp(monkeypatch, tmp_path):
    monkeypatch.setattr(audio_archive, "DB_FILE", tmp_path / "audio_archive.db")
    monkeypatch.setattr(audio_archive, "ARCHIVE_DIR", tmp_path / "archive")
    monkeypatch.setattr(audio_archive, "INGEST_DIR", tmp_path / "ingest")


def _write_audio(tmp_path, name="call.mp3", payload=b"FAKE-MP3-BYTES-0123456789"):
    p = tmp_path / name
    p.write_bytes(payload)
    return p


def test_ingest_transcribes_parses_and_stores(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake_transcriber(FIRE_TEXT))
    src = _write_audio(tmp_path)
    rec = audio_archive.ingest_file(
        src, channel_id="county-public-safety", agency="County Dispatch",
        started_at_ms=T0, source="test",
    )
    assert rec["duplicate"] is False
    assert rec["status"] == "transcribed"
    assert rec["transcript"] == FIRE_TEXT
    assert rec["segments"][0]["text"] == FIRE_TEXT
    assert rec["whisper_model"] == "fake-whisper:test"
    assert rec["call_key"] == f"call:{rec['id']}"
    assert rec["audio_url"] == f"/api/audio/{rec['id']}.mp3"
    # The audio file itself is in the archive, byte-for-byte.
    stored = audio_archive.audio_abspath(rec["id"])
    assert stored is not None and stored.read_bytes() == b"FAKE-MP3-BYTES-0123456789"
    # dispatch_parse ran over the transcript (structure, not exact fields:
    # the parser's contract is its own test suite's business).
    assert rec["parsed"] is None or isinstance(rec["parsed"], dict)


def test_search_by_transcript_text_time_and_channel(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake_transcriber(FIRE_TEXT))
    audio_archive.ingest_file(
        _write_audio(tmp_path, "a.mp3", b"AAAA"),
        channel_id="county-public-safety", agency="County Dispatch",
        started_at_ms=T0, source="test",
    )
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake_transcriber(EMS_TEXT))
    audio_archive.ingest_file(
        _write_audio(tmp_path, "b.mp3", b"BBBB"),
        channel_id="middle-twp-ems", agency="Middle Twp EMS",
        started_at_ms=T0 + HOUR, source="test",
    )
    # Transcript text search (FTS).
    hits = audio_archive.search("structure fire")
    assert len(hits) == 1 and hits[0]["channel_id"] == "county-public-safety"
    hits = audio_archive.search("motor vehicle crash")
    assert len(hits) == 1 and hits[0]["channel_id"] == "middle-twp-ems"
    assert audio_archive.search("helicopter landing zone") == []
    # Time window.
    hits = audio_archive.search(None, from_ms=T0 + 1, to_ms=T0 + 2 * HOUR)
    assert len(hits) == 1 and hits[0]["agency"] == "Middle Twp EMS"
    hits = audio_archive.search(None, from_ms=T0 - HOUR, to_ms=T0 + 1)
    assert len(hits) == 1 and hits[0]["agency"] == "County Dispatch"
    # Channel + agency filters, and text+channel combined.
    hits = audio_archive.search(None, channel_id="middle-twp-ems")
    assert len(hits) == 1
    hits = audio_archive.search("crash", agency="Middle Twp EMS")
    assert len(hits) == 1
    assert audio_archive.search("crash", channel_id="county-public-safety") == []
    # Recent is newest-first.
    hits = audio_archive.recent()
    assert [h["channel_id"] for h in hits] == ["middle-twp-ems", "county-public-safety"]


def test_ingest_is_idempotent(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake_transcriber(FIRE_TEXT))
    src = _write_audio(tmp_path)
    first = audio_archive.ingest_file(
        src, channel_id="county-public-safety", started_at_ms=T0, source="test"
    )
    second = audio_archive.ingest_file(
        src, channel_id="county-public-safety", started_at_ms=T0, source="test"
    )
    assert second["duplicate"] is True and second["id"] == first["id"]
    assert audio_archive.status()["segments"] == 1


def test_no_transcriber_still_archives(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", lambda path: None)
    rec = audio_archive.ingest_file(
        _write_audio(tmp_path), channel_id="county-public-safety",
        started_at_ms=T0, source="test",
    )
    # Recording-first: the audio is archived even with no transcript yet.
    assert rec["status"] == "archived" and rec["transcript"] is None
    st = audio_archive.status()
    assert st["awaiting_transcription"] == 1 and st["transcribed"] == 0
    # Backfill picks it up once a transcriber exists.
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake_transcriber(FIRE_TEXT))
    assert audio_archive.backfill_transcripts() == 1
    assert audio_archive.get_segment(rec["id"])["status"] == "transcribed"


def test_scan_ingest_dir_receiver_drop_contract(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    monkeypatch.setattr(audio_archive, "transcribe_file", _fake_transcriber(EMS_TEXT))
    ingest = tmp_path / "ingest"
    ingest.mkdir()
    # Filename-convention drop: <channel_id>__<rest>.<ext>
    (ingest / "middle-twp-ems__20261213-143000.mp3").write_bytes(b"DROP-1")
    # Sidecar-JSON drop: explicit channel/agency/start/incident link.
    (ingest / "call-0007.mp3").write_bytes(b"DROP-2")
    (ingest / "call-0007.json").write_text(
        '{"channel_id": "county-public-safety", "agency": "County Dispatch",'
        f' "started_at_ms": {T0}, "incident_id": "fw-2026-0007"}}'
    )
    # Unknown channel: left in place, reported as an error, never guessed.
    (ingest / "mystery__x.mp3").write_bytes(b"DROP-3")
    res = audio_archive.scan_ingest_dir()
    assert res["scanned"] == 3 and res["ingested"] == 2 and len(res["errors"]) == 1
    assert (ingest / "mystery__x.mp3").exists()
    assert (ingest / "processed" / "middle-twp-ems__20261213-143000.mp3").exists()
    hits = audio_archive.search(None, channel_id="county-public-safety")
    assert hits[0]["incident_id"] == "fw-2026-0007"
    # A rescan is a no-op.
    res2 = audio_archive.scan_ingest_dir()
    assert res2["scanned"] == 1 and res2["ingested"] == 0  # only the mystery file


def test_status_is_honest_about_coverage(monkeypatch, tmp_path):
    _point_archive_at_tmp(monkeypatch, tmp_path)
    st = audio_archive.status()
    assert st["segments"] == 0
    assert st["state"] == "waiting_on_receiver"
    assert st["receivers_configured"] is False
    assert st["retention"].startswith("permanent")
    njsp = next(c for c in st["channels"] if c["channel_id"] == "njsp-troop-c")
    assert njsp["encrypted"] is True and njsp["archived_segments"] == 0
    assert any("encrypted" in note for note in st["coverage_notes"])
    # No channel in the registry is a Broadcastify feed, ever.
    assert all(
        "broadcastify" not in (c["name"] + c["channel_id"]).lower()
        for c in st["channels"]
    )
