"""audio_archive.py — Cape Dispatch dispatch audio archive.

Recording-first: the ARCHIVE is the product. Every dispatch call the local
receiver hears becomes a permanent, searchable archive record:

    audio file  +  local transcript  +  timestamps  +  channel/agency
    + the parsed incident it produced (app/dispatch_parse.py)

Pipeline: capture -> transcribe locally (Whisper) -> store -> search.
Retrieval is by time window, by channel/agency, and by transcript text
(SQLite FTS5). Records are never deleted by this module; retention is
permanent by design (see docs/AUDIO-ARCHIVE.md).

SOURCE RULES (hard):
  * Ingest is a LOCAL receiver feed only. The receiver (SDRTrunk or a
    recorder script on Legion, when William's hardware exists) drops
    audio files + optional JSON sidecars into AUDIO_INGEST_DIR; this
    module picks them up. No network stream is ever opened here.
  * Broadcastify is BANNED (William was kicked off, Dec 10 2026). There
    is no Broadcastify ingest, fallback, or config in this module and
    there must never be one.
  * Transcription is LOCAL only — faster-whisper on this machine, or an
    operator-supplied local CLI (AUDIO_WHISPER_CMD, same pattern as the
    ATC ingest's ATC_WHISPER_CMD). Never a cloud speech API.

COVERAGE HONESTY (also in docs/AUDIO-ARCHIVE.md and /api/audio/status):
NJICS county police / fire / EMS talkgroups are in the clear (verified
Dec 4 2026), so a local receiver can archive county dispatch audio.
NJ State Police is encrypted, and Ocean City PD is encrypted: Upper,
Dennis, Woodbine, West Cape May and Cape May Point have no municipal
police department (NJSP covers them), so there will never be police
audio for those towns from any receiver. The channel registry below
carries the encrypted channels explicitly so status reporting says so
instead of implying coverage.

Env (names only; values from the service environment):
  AUDIO_ARCHIVE_DB_FILE  archive SQLite DB
                         (default: sidecar/data/audio_archive.db)
  AUDIO_ARCHIVE_DIR      archived audio files
                         (default: sidecar/data/audio-archive/)
  AUDIO_INGEST_DIR       receiver drop folder, scanned by scan_ingest_dir
                         (default: sidecar/data/audio-ingest/)
  AUDIO_WHISPER_MODEL    faster-whisper model name/path (default: base)
  AUDIO_WHISPER_CMD      optional local STT command template; the token
                         {file} is replaced with the audio path (the path
                         is appended when no token is present); stdout is
                         the transcript text. Takes precedence over
                         faster-whisper; yields no segment timestamps.
  AUDIO_CHANNELS_JSON    optional JSON list overriding the channel seed.

Guardrail inherited from dispatch_parse: the archive stores the full
transcript as the permanent record; anything PUBLIC built on top of it
must follow the existing rules (block-level addresses only, no patient
details) — that rounding happens at the publishing layer, not here.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import shlex
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path
from typing import Any

log = logging.getLogger("audio_archive")

_SIDECAR_DIR = Path(__file__).resolve().parent.parent

#: Archive DB (own file, like lightning_watch.db — never the news DB).
DB_FILE = Path(os.getenv("AUDIO_ARCHIVE_DB_FILE", _SIDECAR_DIR / "data" / "audio_archive.db"))
#: Where archived audio files live (YYYY/MM/DD/<channel>/<id>.<ext>).
ARCHIVE_DIR = Path(os.getenv("AUDIO_ARCHIVE_DIR", _SIDECAR_DIR / "data" / "audio-archive"))
#: Receiver drop folder scanned by scan_ingest_dir().
INGEST_DIR = Path(os.getenv("AUDIO_INGEST_DIR", _SIDECAR_DIR / "data" / "audio-ingest"))

AUDIO_EXTS = frozenset({".mp3", ".wav", ".m4a", ".ogg", ".flac"})
MEDIA_TYPES = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
}

#: Ingest scan cadence for the main.py background loop.
SCAN_INTERVAL_S = 60

# ---------------------------------------------------------------------------
# Channel registry. Channels are the receiver's talkgroups/feeds. The seed
# mirrors the agencies in the curated Fire Wire table (names/agencies only —
# the old Broadcastify feed ids are NOT carried over; they are not ours).
# `encrypted: True` channels can never produce audio; they exist so status
# reporting is honest about the gap.
# ---------------------------------------------------------------------------
DEFAULT_CHANNELS: list[dict[str, Any]] = [
    {
        "channel_id": "county-public-safety",
        "name": "Cape May County Public Safety",
        "agency": "County Dispatch",
        "kind": "mixed",
        "encrypted": False,
        "note": "Fire, EMS and county-wide emergency dispatch (NJICS, in the clear).",
    },
    {
        "channel_id": "middle-twp-fire",
        "name": "Middle Township Volunteer Fire",
        "agency": "Middle Twp Fire",
        "kind": "fire",
        "encrypted": False,
        "note": "Middle Township fire & rescue ops.",
    },
    {
        "channel_id": "middle-twp-ems",
        "name": "Middle Township Ambulance",
        "agency": "Middle Twp EMS",
        "kind": "ems",
        "encrypted": False,
        "note": "Middle Township EMS.",
    },
    {
        "channel_id": "ocean-city-fire",
        "name": "Ocean City Fire Rescue",
        "agency": "Ocean City",
        "kind": "fire",
        "encrypted": False,
        "note": "Ocean City Fire Department and marine ops. (Ocean City PD is encrypted — see njsp note.)",
    },
    {
        "channel_id": "rio-grande-fire",
        "name": "Rio Grande Fire",
        "agency": "Rio Grande Fire",
        "kind": "fire",
        "encrypted": False,
        "note": "Rio Grande (Middle Township) fire.",
    },
    {
        "channel_id": "lower-twp-fire",
        "name": "Lower Township Fire Dispatch",
        "agency": "Lower Twp Fire",
        "kind": "fire",
        "encrypted": False,
        "note": "Lower Township fire dispatch.",
    },
    {
        "channel_id": "regional-mutual-aid",
        "name": "Atlantic & Cape May Counties — Southern",
        "agency": "Regional Mutual Aid",
        "kind": "mixed",
        "encrypted": False,
        "note": "Regional mutual-aid coordination.",
    },
    {
        "channel_id": "njsp-troop-c",
        "name": "NJ State Police Troop C",
        "agency": "NJSP Troop C",
        "kind": "police",
        "encrypted": True,
        "note": (
            "ENCRYPTED — no receiver can archive this audio. NJSP covers "
            "Upper, Dennis, Woodbine, West Cape May and Cape May Point, "
            "which have no municipal police department: there is no police "
            "audio for those towns and there never will be from a receiver."
        ),
    },
]

COVERAGE_NOTES: list[str] = [
    "NJICS county police, fire and EMS talkgroups are in the clear "
    "(receivability verified Dec 4, 2026); a local SDR receiver can "
    "archive them.",
    "NJ State Police is encrypted (2026 change) and Ocean City PD is "
    "encrypted. Upper, Dennis, Woodbine, West Cape May and Cape May "
    "Point are NJSP-covered towns with no municipal PD — no police "
    "audio exists for them from any receiver.",
    "Until a receiver is connected, the archive is empty by design: "
    "status reports waiting_on_receiver rather than implying coverage.",
]

_SCHEMA = """
CREATE TABLE IF NOT EXISTS channels (
  channel_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  agency TEXT,
  kind TEXT,
  encrypted INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE TABLE IF NOT EXISTS audio_segments (
  id INTEGER PRIMARY KEY,
  segment_key TEXT UNIQUE NOT NULL,
  channel_id TEXT NOT NULL,
  agency TEXT,
  started_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  duration_s REAL,
  audio_relpath TEXT NOT NULL,
  audio_format TEXT,
  audio_bytes INTEGER,
  source TEXT NOT NULL DEFAULT 'receiver',
  source_detail TEXT,
  status TEXT NOT NULL DEFAULT 'archived',
  transcript TEXT,
  transcript_json TEXT,
  language TEXT,
  whisper_model TEXT,
  parsed_json TEXT,
  incident_id TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audio_started ON audio_segments(started_at_ms);
CREATE INDEX IF NOT EXISTS idx_audio_channel_started
  ON audio_segments(channel_id, started_at_ms);
CREATE VIRTUAL TABLE IF NOT EXISTS audio_segments_fts
  USING fts5(transcript, content='audio_segments', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS audio_segments_ai
  AFTER INSERT ON audio_segments BEGIN
    INSERT INTO audio_segments_fts(rowid, transcript)
      VALUES (new.id, new.transcript);
  END;
CREATE TRIGGER IF NOT EXISTS audio_segments_ad
  AFTER DELETE ON audio_segments BEGIN
    INSERT INTO audio_segments_fts(audio_segments_fts, rowid, transcript)
      VALUES ('delete', old.id, old.transcript);
  END;
CREATE TRIGGER IF NOT EXISTS audio_segments_au
  AFTER UPDATE OF transcript ON audio_segments BEGIN
    INSERT INTO audio_segments_fts(audio_segments_fts, rowid, transcript)
      VALUES ('delete', old.id, old.transcript);
    INSERT INTO audio_segments_fts(rowid, transcript)
      VALUES (new.id, new.transcript);
  END;
"""


def _channels_seed() -> list[dict[str, Any]]:
    raw = os.getenv("AUDIO_CHANNELS_JSON", "").strip()
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list) and parsed:
                return parsed
        except (ValueError, TypeError):
            log.warning("audio_archive: AUDIO_CHANNELS_JSON unparseable; using seed")
    return DEFAULT_CHANNELS


def open_db() -> sqlite3.Connection:
    """Open (creating if needed) the archive DB with schema + seed applied."""
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(DB_FILE), timeout=30)
    con.row_factory = sqlite3.Row
    con.executescript(_SCHEMA)
    for ch in _channels_seed():
        con.execute(
            "INSERT OR IGNORE INTO channels"
            " (channel_id, name, agency, kind, encrypted, note)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (
                ch["channel_id"],
                ch.get("name") or ch["channel_id"],
                ch.get("agency"),
                ch.get("kind"),
                1 if ch.get("encrypted") else 0,
                ch.get("note"),
            ),
        )
    con.commit()
    return con


def init_db() -> None:
    with open_db():
        pass


def channels() -> list[dict[str, Any]]:
    with open_db() as con:
        rows = con.execute(
            "SELECT channel_id, name, agency, kind, encrypted, note"
            " FROM channels ORDER BY channel_id"
        ).fetchall()
    return [
        {**dict(r), "encrypted": bool(r["encrypted"])} for r in rows
    ]


# ---------------------------------------------------------------------------
# Transcription — local only. Resolution order:
#   1. AUDIO_WHISPER_CMD (operator's local STT CLI; stdout = text)
#   2. faster-whisper, when importable (model AUDIO_WHISPER_MODEL)
#   3. None — the segment stays 'archived' (audio is the product; the
#      transcript can be backfilled later by backfill_transcripts()).
# ---------------------------------------------------------------------------
_whisper_model = None


def _transcribe_via_cmd(path: Path) -> dict[str, Any] | None:
    template = os.getenv("AUDIO_WHISPER_CMD", "").strip()
    if not template:
        return None
    try:
        argv = shlex.split(template)
    except ValueError:
        log.warning("audio_archive: AUDIO_WHISPER_CMD unparseable")
        return None
    if "{file}" in argv:
        argv = [str(path) if a == "{file}" else a for a in argv]
    else:
        argv = [*argv, str(path)]
    try:
        out = subprocess.run(
            argv, capture_output=True, text=True, timeout=1800, check=False
        )
    except (OSError, subprocess.SubprocessError) as exc:
        log.warning("audio_archive: whisper cmd failed to run: %s", exc)
        return None
    if out.returncode != 0:
        log.warning(
            "audio_archive: whisper cmd exit %s: %s",
            out.returncode,
            (out.stderr or "")[-300:],
        )
        return None
    text = (out.stdout or "").strip()
    return {
        "text": text,
        "segments": [{"start_s": 0.0, "end_s": None, "text": text}] if text else [],
        "language": None,
        "model": f"cmd:{argv[0]}",
    }


def _decode_audio_ffmpeg(path: Path):
    """Decode any audio file to 16 kHz mono float32 via ffmpeg.

    faster-whisper's own decode path rides on PyAV, whose open() kwargs
    drift between releases; ffmpeg is already this stack's audio tool
    (ffprobe measures durations here), so decode with it and hand
    faster-whisper the samples. Returns None when ffmpeg is unavailable.
    """
    try:
        import numpy as np

        out = subprocess.run(
            [
                "ffmpeg", "-v", "error", "-i", str(path),
                "-f", "f32le", "-ac", "1", "-ar", "16000", "-",
            ],
            capture_output=True, timeout=900, check=False,
        )
        if out.returncode != 0 or not out.stdout:
            return None
        return np.frombuffer(out.stdout, dtype=np.float32).copy()
    except (OSError, subprocess.SubprocessError, ImportError):
        return None


def _transcribe_via_faster_whisper(path: Path) -> dict[str, Any] | None:
    global _whisper_model
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return None
    model_name = os.getenv("AUDIO_WHISPER_MODEL", "base")
    if _whisper_model is None:
        _whisper_model = WhisperModel(model_name, device="cpu", compute_type="int8")
    samples = _decode_audio_ffmpeg(path)
    segments, info = _whisper_model.transcribe(
        samples if samples is not None else str(path), beam_size=5
    )
    segs = [
        {"start_s": round(s.start, 3), "end_s": round(s.end, 3), "text": s.text.strip()}
        for s in segments
    ]
    return {
        "text": " ".join(s["text"] for s in segs).strip(),
        "segments": segs,
        "language": getattr(info, "language", None),
        "model": f"faster-whisper:{model_name}",
    }


def transcribe_file(path: Path) -> dict[str, Any] | None:
    """Transcribe one audio file locally. None when no transcriber exists."""
    result = _transcribe_via_cmd(Path(path))
    if result is not None:
        return result
    try:
        return _transcribe_via_faster_whisper(Path(path))
    except Exception as exc:  # model download / decode failure: archive stands
        log.warning("audio_archive: faster-whisper failed on %s: %s", path, exc)
        return None


def _probe_duration_s(path: Path) -> float | None:
    try:
        out = subprocess.run(
            [
                "ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "csv=p=0", str(path),
            ],
            capture_output=True, text=True, timeout=30, check=False,
        )
        return round(float(out.stdout.strip()), 3)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _parse_transcript(text: str | None) -> dict[str, Any] | None:
    if not text:
        return None
    try:
        from app import dispatch_parse

        return dispatch_parse.parse(text)
    except Exception as exc:  # parser must never lose an archived call
        log.warning("audio_archive: dispatch_parse failed: %s", exc)
        return None


def _record_dict(row: sqlite3.Row) -> dict[str, Any]:
    rec = dict(row)
    rec["call_key"] = f"call:{rec['id']}"
    ext = rec.get("audio_format") or "mp3"
    rec["audio_url"] = f"/api/audio/{rec['id']}.{ext}"
    for field, key in (("transcript_json", "segments"), ("parsed_json", "parsed")):
        raw = rec.get(field)
        rec[key] = json.loads(raw) if raw else None
        del rec[field]
    return rec


_RECORD_COLUMNS = (
    "id, segment_key, channel_id, agency, started_at_ms, ended_at_ms,"
    " duration_s, audio_relpath, audio_format, audio_bytes, source,"
    " source_detail, status, transcript, transcript_json, language,"
    " whisper_model, parsed_json, incident_id, created_at_ms"
)


def get_segment(segment_id: int) -> dict[str, Any] | None:
    with open_db() as con:
        row = con.execute(
            f"SELECT {_RECORD_COLUMNS} FROM audio_segments WHERE id = ?",
            (int(segment_id),),
        ).fetchone()
    return _record_dict(row) if row else None


def audio_abspath(segment_id: int) -> Path | None:
    """Absolute path of a segment's archived audio (for serving)."""
    with open_db() as con:
        row = con.execute(
            "SELECT audio_relpath FROM audio_segments WHERE id = ?",
            (int(segment_id),),
        ).fetchone()
    if not row:
        return None
    path = (ARCHIVE_DIR / row["audio_relpath"]).resolve()
    if ARCHIVE_DIR.resolve() not in path.parents:
        return None  # never serve outside the archive root
    return path if path.exists() else None


def ingest_file(
    path: Path,
    *,
    channel_id: str,
    agency: str | None = None,
    started_at_ms: int | None = None,
    source: str = "file-drop",
    source_detail: str | None = None,
    incident_id: str | None = None,
    transcribe: bool = True,
) -> dict[str, Any]:
    """Archive one audio file: copy, transcribe, parse, store. Idempotent.

    The same audio bytes + start time always map to the same record
    (segment_key), so a receiver re-drop or a scan retry never duplicates
    the archive.
    """
    path = Path(path)
    data = path.read_bytes()
    if started_at_ms is None:
        started_at_ms = int(path.stat().st_mtime * 1000)
    segment_key = f"{hashlib.sha256(data).hexdigest()}:{started_at_ms}"
    with open_db() as con:
        existing = con.execute(
            f"SELECT {_RECORD_COLUMNS} FROM audio_segments WHERE segment_key = ?",
            (segment_key,),
        ).fetchone()
    if existing:
        return {**_record_dict(existing), "duplicate": True}

    ext = path.suffix.lower().lstrip(".") or "mp3"
    started = time.gmtime(started_at_ms / 1000)
    relpath = (
        f"{started.tm_year:04d}/{started.tm_mon:02d}/{started.tm_mday:02d}"
        f"/{channel_id}/pending.{ext}"
    )
    dest = ARCHIVE_DIR / relpath
    dest.parent.mkdir(parents=True, exist_ok=True)
    # Write to a temp name first; renamed to <id>.<ext> once the row exists.
    tmp_dest = dest.with_name(f"tmp-{segment_key[:16]}.{ext}")
    tmp_dest.write_bytes(data)
    duration_s = _probe_duration_s(tmp_dest)

    now_ms = int(time.time() * 1000)
    with open_db() as con:
        cur = con.execute(
            "INSERT INTO audio_segments"
            " (segment_key, channel_id, agency, started_at_ms, ended_at_ms,"
            "  duration_s, audio_relpath, audio_format, audio_bytes, source,"
            "  source_detail, status, incident_id, created_at_ms)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'archived', ?, ?)",
            (
                segment_key,
                channel_id,
                agency,
                started_at_ms,
                started_at_ms + int(duration_s * 1000) if duration_s else None,
                duration_s,
                relpath,
                ext,
                len(data),
                source,
                source_detail,
                incident_id,
                now_ms,
            ),
        )
        segment_id = int(cur.lastrowid)
        final_rel = relpath.replace("pending.", f"{segment_id}.")
        con.execute(
            "UPDATE audio_segments SET audio_relpath = ? WHERE id = ?",
            (final_rel, segment_id),
        )
        con.commit()
    tmp_dest.rename(ARCHIVE_DIR / final_rel)

    if transcribe:
        _transcribe_segment(segment_id, ARCHIVE_DIR / final_rel)
    rec = get_segment(segment_id)
    return {**(rec or {}), "duplicate": False}


def _transcribe_segment(segment_id: int, audio_path: Path) -> None:
    result = transcribe_file(audio_path)
    if result is None:
        return  # stays 'archived'; backfill_transcripts() can retry later
    parsed = _parse_transcript(result["text"])
    with open_db() as con:
        con.execute(
            "UPDATE audio_segments SET status = 'transcribed', transcript = ?,"
            " transcript_json = ?, language = ?, whisper_model = ?,"
            " parsed_json = ? WHERE id = ?",
            (
                result["text"] or None,
                json.dumps(result["segments"]),
                result.get("language"),
                result.get("model"),
                json.dumps(parsed) if parsed else None,
                segment_id,
            ),
        )
        con.commit()


def backfill_transcripts(limit: int = 50) -> int:
    """Transcribe archived-but-untranscribed segments. Returns the count."""
    with open_db() as con:
        rows = con.execute(
            "SELECT id, audio_relpath FROM audio_segments"
            " WHERE status = 'archived' ORDER BY started_at_ms LIMIT ?",
            (int(limit),),
        ).fetchall()
    done = 0
    for row in rows:
        path = ARCHIVE_DIR / row["audio_relpath"]
        if not path.exists():
            continue
        _transcribe_segment(int(row["id"]), path)
        rec = get_segment(int(row["id"]))
        if rec and rec["status"] == "transcribed":
            done += 1
    return done


def _sidecar_meta(audio_path: Path) -> dict[str, Any]:
    meta_path = audio_path.with_suffix(".json")
    if not meta_path.exists():
        return {}
    try:
        parsed = json.loads(meta_path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except (ValueError, OSError):
        return {}


def _started_from_meta(meta: dict[str, Any], audio_path: Path) -> int | None:
    if isinstance(meta.get("started_at_ms"), (int, float)):
        return int(meta["started_at_ms"])
    raw = meta.get("started_at")
    if isinstance(raw, str) and raw:
        try:
            from datetime import datetime, timezone

            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
        except ValueError:
            return None
    return None


def scan_ingest_dir() -> dict[str, Any]:
    """Archive everything the receiver dropped in INGEST_DIR.

    Drop contract (see docs/AUDIO-ARCHIVE.md): audio files named
    `<channel_id>__<anything>.<ext>` or any name with a same-stem `.json`
    sidecar carrying channel_id / agency / started_at / incident_id.
    Processed files move to INGEST_DIR/processed/ so a rescan is a no-op.
    """
    result = {"scanned": 0, "ingested": 0, "duplicates": 0, "errors": []}
    if not INGEST_DIR.exists():
        return result
    known = {c["channel_id"] for c in channels()}
    processed_dir = INGEST_DIR / "processed"
    for audio_path in sorted(INGEST_DIR.iterdir()):
        if not audio_path.is_file() or audio_path.suffix.lower() not in AUDIO_EXTS:
            continue
        result["scanned"] += 1
        meta = _sidecar_meta(audio_path)
        channel_id = meta.get("channel_id")
        if not channel_id and "__" in audio_path.stem:
            candidate = audio_path.stem.split("__", 1)[0]
            if candidate in known:
                channel_id = candidate
        if channel_id not in known:
            result["errors"].append(
                f"{audio_path.name}: unknown channel {channel_id!r} — left in place"
            )
            continue
        try:
            rec = ingest_file(
                audio_path,
                channel_id=channel_id,
                agency=meta.get("agency"),
                started_at_ms=_started_from_meta(meta, audio_path),
                source=str(meta.get("source") or "receiver"),
                source_detail=audio_path.name,
                incident_id=meta.get("incident_id"),
            )
        except Exception as exc:  # one bad drop must not stall the archive
            result["errors"].append(f"{audio_path.name}: {exc}")
            continue
        if rec.get("duplicate"):
            result["duplicates"] += 1
        else:
            result["ingested"] += 1
        processed_dir.mkdir(parents=True, exist_ok=True)
        shutil.move(str(audio_path), str(processed_dir / audio_path.name))
        meta_path = audio_path.with_suffix(".json")
        if meta_path.exists():
            shutil.move(str(meta_path), str(processed_dir / meta_path.name))
    return result


async def _background_scanner() -> None:
    """main.py loop: pick up receiver drops every SCAN_INTERVAL_S."""
    while True:
        try:
            res = await asyncio.to_thread(scan_ingest_dir)
            if res["ingested"] or res["errors"]:
                log.info("audio_archive scan: %s", res)
        except Exception as exc:  # never kill the loop
            log.warning("audio_archive scan error: %s", exc)
        await asyncio.sleep(SCAN_INTERVAL_S)


def _fts_query(text: str) -> str:
    terms = [t for t in text.replace('"', " ").split() if t]
    return " AND ".join(f'"{t}"*' for t in terms)


def search(
    q: str | None = None,
    *,
    channel_id: str | None = None,
    agency: str | None = None,
    from_ms: int | None = None,
    to_ms: int | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    """Search the archive: transcript text (FTS5) + time/channel filters."""
    limit = max(1, min(int(limit), 500))
    clauses: list[str] = []
    params: list[Any] = []
    if q and q.strip():
        clauses.append("s.id IN (SELECT rowid FROM audio_segments_fts"
                       " WHERE audio_segments_fts MATCH ?)")
        params.append(_fts_query(q))
    if channel_id:
        clauses.append("s.channel_id = ?")
        params.append(channel_id)
    if agency:
        clauses.append("s.agency = ?")
        params.append(agency)
    if from_ms is not None:
        clauses.append("s.started_at_ms >= ?")
        params.append(int(from_ms))
    if to_ms is not None:
        clauses.append("s.started_at_ms <= ?")
        params.append(int(to_ms))
    where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
    with open_db() as con:
        rows = con.execute(
            f"SELECT {', '.join('s.' + c.strip() for c in _RECORD_COLUMNS.split(','))}"
            f" FROM audio_segments s{where}"
            " ORDER BY s.started_at_ms DESC LIMIT ?",
            [*params, limit],
        ).fetchall()
    return [_record_dict(r) for r in rows]


def recent(limit: int = 50, channel_id: str | None = None) -> list[dict[str, Any]]:
    return search(None, channel_id=channel_id, limit=limit)


def status() -> dict[str, Any]:
    with open_db() as con:
        totals = con.execute(
            "SELECT COUNT(*) AS n, COALESCE(SUM(duration_s), 0) AS dur,"
            " MIN(started_at_ms) AS oldest, MAX(started_at_ms) AS newest"
            " FROM audio_segments"
        ).fetchone()
        by_channel = {
            r["channel_id"]: r["n"]
            for r in con.execute(
                "SELECT channel_id, COUNT(*) AS n FROM audio_segments"
                " GROUP BY channel_id"
            ).fetchall()
        }
        by_status = {
            r["status"]: r["n"]
            for r in con.execute(
                "SELECT status, COUNT(*) AS n FROM audio_segments GROUP BY status"
            ).fetchall()
        }
    chans = channels()
    for ch in chans:
        ch["archived_segments"] = by_channel.get(ch["channel_id"], 0)
    return {
        "service": "dispatch-audio-archive",
        "segments": totals["n"],
        "transcribed": by_status.get("transcribed", 0),
        "awaiting_transcription": by_status.get("archived", 0),
        "total_duration_s": round(float(totals["dur"] or 0), 1),
        "oldest_ms": totals["oldest"],
        "newest_ms": totals["newest"],
        "retention": "permanent — archive records are never auto-deleted",
        "receivers_configured": totals["n"] > 0,
        "state": "archiving" if totals["n"] else "waiting_on_receiver",
        "channels": chans,
        "coverage_notes": COVERAGE_NOTES,
    }


def _main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(prog="audio_archive")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_ingest = sub.add_parser("ingest", help="archive one audio file")
    p_ingest.add_argument("file")
    p_ingest.add_argument("--channel", required=True)
    p_ingest.add_argument("--agency")
    p_ingest.add_argument("--at-ms", type=int)
    p_ingest.add_argument("--incident")
    sub.add_parser("scan", help="archive everything in the ingest drop folder")
    p_backfill = sub.add_parser(
        "backfill", help="transcribe archived-but-untranscribed segments"
    )
    p_backfill.add_argument("--limit", type=int, default=50)
    p_search = sub.add_parser("search", help="search transcripts")
    p_search.add_argument("query")
    p_search.add_argument("--channel")
    p_search.add_argument("--limit", type=int, default=20)
    sub.add_parser("status")
    args = parser.parse_args(argv)

    if args.cmd == "ingest":
        rec = ingest_file(
            Path(args.file),
            channel_id=args.channel,
            agency=args.agency,
            started_at_ms=args.at_ms,
            source="manual",
            incident_id=args.incident,
        )
        print(json.dumps(rec, indent=2))
    elif args.cmd == "scan":
        print(json.dumps(scan_ingest_dir(), indent=2))
    elif args.cmd == "backfill":
        print(json.dumps({"transcribed": backfill_transcripts(args.limit)}, indent=2))
    elif args.cmd == "search":
        hits = search(args.query, channel_id=args.channel, limit=args.limit)
        print(json.dumps(hits, indent=2))
    elif args.cmd == "status":
        print(json.dumps(status(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
