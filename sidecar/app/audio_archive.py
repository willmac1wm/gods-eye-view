"""audio_archive.py — Cape Dispatch dispatch audio archive.

Recording-first: the ARCHIVE is the product. Every dispatch call the local
receiver hears becomes a permanent, searchable archive record:

    audio file  +  local transcript  +  timestamps  +  channel/agency
    + the parsed incident it produced (app/dispatch_parse.py)

Pipeline: capture -> transcribe locally (Whisper) -> store -> search.
Retrieval is by time window, by channel/agency, and by transcript text
(SQLite FTS5). Records are never deleted by this module; retention is
permanent by design (see docs/AUDIO-ARCHIVE.md).

Transcript hygiene (app/audio_hygiene.py, lessons from the legacy
pipeline, improved): the raw Whisper output is kept verbatim in
`transcript_raw`; `transcript` is the cleaned text — hallucination /
prompt-echo / repetition / garbage segments filtered, local-name
phonetic fixes applied from a data table — and every action taken is
logged on the record (`hygiene_json`). Nothing is discarded silently.
Confidence is the engine's real per-segment avg_logprob /
no_speech_prob, never a constant. Spoken (radio) transcripts that the
typed Fire Wire grammar cannot read fall back to app/radio_parse.py so
parsed_json is populated for radio traffic too.

Liveness is a first-class output, not a side effect: per-channel
last-audio / last-decoded heartbeats feed an explicit silence state in
status() (ok / silent / waiting_on_receiver / encrypted), designed to
be polled by an external watchdog. The legacy pipeline healed silently
and told no one when it died; this archive reports silence instead.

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
  AUDIO_SILENCE_THRESHOLD_S
                         seconds without a decoded call before a channel
                         reports silence_state='silent' in status()
                         (default: 3600). Read on every status() call so
                         an operator (or a test) can retune it live.

Guardrail inherited from dispatch_parse: the archive stores the full
transcript as the permanent record; anything PUBLIC built on top of it
must follow the existing rules (block-level addresses only, no patient
details) — that rounding happens at the publishing layer, not here.
"""
from __future__ import annotations

import asyncio
import hashlib
import inspect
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
  transcript_raw TEXT,
  transcript_json TEXT,
  hygiene_json TEXT,
  confidence_json TEXT,
  sensitive INTEGER NOT NULL DEFAULT 0,
  sensitivity_json TEXT,
  language TEXT,
  whisper_model TEXT,
  parsed_json TEXT,
  incident_id TEXT,
  transcribe_attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_activity (
  channel_id TEXT PRIMARY KEY,
  last_audio_ms INTEGER,
  last_decoded_ms INTEGER,
  updated_ms INTEGER NOT NULL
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


#: Columns added after the first archive schema shipped; open_db()
#: applies them to older DBs in place (SQLite ADD COLUMN, constant
#: defaults only — existing records are never rewritten by a migration).
_ADDED_COLUMNS: dict[str, str] = {
    "transcript_raw": "TEXT",
    "hygiene_json": "TEXT",
    "confidence_json": "TEXT",
    "sensitive": "INTEGER NOT NULL DEFAULT 0",
    "sensitivity_json": "TEXT",
    "transcribe_attempts": "INTEGER NOT NULL DEFAULT 0",
    "next_retry_ms": "INTEGER",
}


def _migrate(con: sqlite3.Connection) -> None:
    existing = {
        r["name"] for r in con.execute("PRAGMA table_info(audio_segments)")
    }
    for name, decl in _ADDED_COLUMNS.items():
        if name not in existing:
            con.execute(f"ALTER TABLE audio_segments ADD COLUMN {name} {decl}")


def open_db() -> sqlite3.Connection:
    """Open (creating if needed) the archive DB with schema + seed applied."""
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(DB_FILE), timeout=30)
    con.row_factory = sqlite3.Row
    con.executescript(_SCHEMA)
    _migrate(con)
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
#
# Retry policy (explicit, bounded): a failed attempt books
# transcribe_attempts + next_retry_ms with exponential backoff
# (retry_delay_s); after TRANSCRIBE_MAX_ATTEMPTS the segment rests in
# the backfill pool — backfill_transcripts() is the operator escalation
# and ignores the schedule. The background loop retries only what is due.
# ---------------------------------------------------------------------------
_whisper_model = None

#: Automatic transcription attempts before a segment rests in backfill.
TRANSCRIBE_MAX_ATTEMPTS = 3
RETRY_BASE_S = 60
RETRY_CAP_S = 3600

#: Long recordings are transcribed in windows of this many seconds;
#: each call's true start = block start + segment offset within its
#: window (the legacy pipeline's chunking discipline).
WINDOW_S = 30.0
_SAMPLE_RATE = 16000


def retry_delay_s(attempts: int) -> int | None:
    """Seconds to wait before the next automatic attempt, or None when
    the attempt budget is spent (attempts = failures so far)."""
    if attempts >= TRANSCRIBE_MAX_ATTEMPTS:
        return None
    return min(RETRY_BASE_S * (2 ** (attempts - 1)), RETRY_CAP_S)


def build_whisper_prompt() -> str:
    """Whisper initial prompt — prompt discipline (legacy lesson):
    place names and unit designators ONLY, built from the hygiene
    module's vocabulary. Incident/nature words are excluded by
    construction (app/audio_hygiene.INCIDENT_KEYWORDS) and a test
    asserts the built prompt stays clean: on dead air the model echoes
    its prompt, and a prompt containing incident words manufactures
    fake incidents out of silence.
    """
    from app import audio_hygiene

    return audio_hygiene.build_prompt()


def _transcribe_via_cmd(path: Path, prompt: str | None = None) -> dict[str, Any] | None:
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


def _fw_segments(seg_iter: Any) -> list[dict[str, Any]]:
    """faster-whisper segments -> archive segment dicts, carrying the
    engine's real per-segment signals (avg_logprob / no_speech_prob).
    Those signals feed both the hygiene filters and the record's
    confidence summary — the legacy pipeline's flat 0.65 confidence
    constant is deliberately NOT reproduced here."""
    out: list[dict[str, Any]] = []
    for s in seg_iter:
        lp = getattr(s, "avg_logprob", None)
        nsp = getattr(s, "no_speech_prob", None)
        out.append(
            {
                "start_s": round(s.start, 3),
                "end_s": round(s.end, 3),
                "text": s.text.strip(),
                "avg_logprob": round(float(lp), 4) if lp is not None else None,
                "no_speech_prob": round(float(nsp), 4) if nsp is not None else None,
            }
        )
    return out


def _merge_window_segments(
    windows: list[tuple[float, list[dict[str, Any]]]],
) -> list[dict[str, Any]]:
    """Merge per-window segments into block-relative timestamps:
    true start = window offset + segment offset within the window."""
    merged: list[dict[str, Any]] = []
    for offset_s, segs in windows:
        for s in segs:
            merged.append(
                {
                    **s,
                    "start_s": (
                        round(s["start_s"] + offset_s, 3)
                        if s.get("start_s") is not None
                        else None
                    ),
                    "end_s": (
                        round(s["end_s"] + offset_s, 3)
                        if s.get("end_s") is not None
                        else None
                    ),
                }
            )
    merged.sort(key=lambda s: s["start_s"] if s.get("start_s") is not None else 0.0)
    return merged


def _transcribe_via_faster_whisper(
    path: Path, prompt: str | None = None
) -> dict[str, Any] | None:
    global _whisper_model
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return None
    model_name = os.getenv("AUDIO_WHISPER_MODEL", "base")
    if _whisper_model is None:
        _whisper_model = WhisperModel(model_name, device="cpu", compute_type="int8")
    kwargs: dict[str, Any] = {
        "beam_size": 5,
        # VAD first (legacy lesson): dead air is filtered before decode
        # instead of being hallucinated over afterwards.
        "vad_filter": True,
        "vad_parameters": {"min_silence_duration_ms": 500},
        # No conditioning on prior text: stops one garbled segment from
        # dragging the next into a repetition loop.
        "condition_on_previous_text": False,
    }
    if prompt:
        kwargs["initial_prompt"] = prompt
    samples = _decode_audio_ffmpeg(path)
    if samples is None:
        # No ffmpeg: hand faster-whisper the file; no windowing possible.
        segments, info = _whisper_model.transcribe(str(path), **kwargs)
        segs = _fw_segments(segments)
        return {
            "text": " ".join(s["text"] for s in segs).strip(),
            "segments": segs,
            "language": getattr(info, "language", None),
            "model": f"faster-whisper:{model_name}",
        }
    total_s = len(samples) / _SAMPLE_RATE
    if total_s <= WINDOW_S + 5:
        segments, info = _whisper_model.transcribe(samples, **kwargs)
        segs = _fw_segments(segments)
    else:
        # Long recording: transcribe in ~30 s windows and re-offset the
        # segments onto the block timeline (see _merge_window_segments).
        windows: list[tuple[float, list[dict[str, Any]]]] = []
        info = None
        step = int(WINDOW_S * _SAMPLE_RATE)
        for start in range(0, len(samples), step):
            chunk = samples[start : start + step]
            if len(chunk) < _SAMPLE_RATE // 10:
                continue  # sub-0.1 s tail: not worth a decode pass
            w_segments, w_info = _whisper_model.transcribe(chunk, **kwargs)
            if info is None:
                info = w_info
            windows.append((start / _SAMPLE_RATE, _fw_segments(w_segments)))
        segs = _merge_window_segments(windows)
    return {
        "text": " ".join(s["text"] for s in segs).strip(),
        "segments": segs,
        "language": getattr(info, "language", None),
        "model": f"faster-whisper:{model_name}",
    }


def transcribe_file(path: Path, prompt: str | None = None) -> dict[str, Any] | None:
    """Transcribe one audio file locally. None when no transcriber exists.

    `prompt` is the Whisper initial prompt (place names + unit
    designators only — see build_whisper_prompt). The CMD transcriber
    takes no prompt; its single-segment output carries no engine
    signals, and the record says so rather than inventing them.
    """
    result = _transcribe_via_cmd(Path(path))
    if result is not None:
        return result
    try:
        return _transcribe_via_faster_whisper(Path(path), prompt)
    except Exception as exc:  # model download / decode failure: archive stands
        log.warning("audio_archive: faster-whisper failed on %s: %s", path, exc)
        return None


def _call_transcriber(path: Path, prompt: str | None) -> dict[str, Any] | None:
    """Call transcribe_file, tolerating single-argument stand-ins.

    Tests (and operator scripts) substitute transcribe_file with fakes
    that take only a path; inspect the callable instead of masking a
    TypeError raised inside a real transcriber.
    """
    fn = transcribe_file
    try:
        params = list(inspect.signature(fn).parameters.values())
        accepts_prompt = any(p.kind == p.VAR_POSITIONAL for p in params) or (
            len(
                [
                    p
                    for p in params
                    if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)
                ]
            )
            >= 2
        )
    except (TypeError, ValueError):
        accepts_prompt = True
    return fn(path, prompt) if accepts_prompt else fn(path)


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
    """Structured extraction for a cleaned transcript.

    The typed Fire Wire grammar (dispatch_parse) goes first; spoken
    radio sentences it cannot read fall back to radio_parse, the
    free-form extractor — the legacy pipeline extracted every
    transcript it stored, and radio traffic must not come back with an
    empty parsed_json just because it was spoken instead of typed.
    """
    if not text:
        return None
    try:
        from app import dispatch_parse

        parsed = dispatch_parse.parse(text)
        if parsed is not None:
            return parsed
    except Exception as exc:  # parser must never lose an archived call
        log.warning("audio_archive: dispatch_parse failed: %s", exc)
    try:
        from app import radio_parse

        return radio_parse.parse_radio_transcript(text)
    except Exception as exc:
        log.warning("audio_archive: radio_parse failed: %s", exc)
        return None


def _record_dict(row: sqlite3.Row) -> dict[str, Any]:
    rec = dict(row)
    rec["call_key"] = f"call:{rec['id']}"
    ext = rec.get("audio_format") or "mp3"
    rec["audio_url"] = f"/api/audio/{rec['id']}.{ext}"
    rec["sensitive"] = bool(rec.get("sensitive"))
    for field, key in (
        ("transcript_json", "segments"),
        ("parsed_json", "parsed"),
        ("hygiene_json", "hygiene"),
        ("confidence_json", "confidence"),
        ("sensitivity_json", "sensitivity"),
    ):
        raw = rec.get(field)
        rec[key] = json.loads(raw) if raw else None
        if field in rec:
            del rec[field]
    return rec


_RECORD_COLUMNS = (
    "id, segment_key, channel_id, agency, started_at_ms, ended_at_ms,"
    " duration_s, audio_relpath, audio_format, audio_bytes, source,"
    " source_detail, status, transcript, transcript_raw, transcript_json,"
    " hygiene_json, confidence_json, sensitive, sensitivity_json, language,"
    " whisper_model, parsed_json, incident_id, transcribe_attempts,"
    " next_retry_ms, created_at_ms"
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


#: Clip padding (legacy lesson): a sliced call never starts mid-word —
#: 2 s of pre-roll before the requested start, 4 s of tail after the
#: requested end, clamped to the recording.
CLIP_PRE_ROLL_S = 2.0
CLIP_TAIL_PAD_S = 4.0


def make_clip(segment_id: int, start_s: float, end_s: float) -> Path | None:
    """Slice one call's audio [start_s, end_s] with padding applied.

    Returns a WAV under ARCHIVE_DIR/../audio-clips/ (cached by segment
    + padded window), or None when the segment, window or ffmpeg is
    unavailable. WAV out regardless of the stored format: the legacy
    pipeline learned that some source encodings are refused by browser
    <audio>; a 16 kHz mono WAV plays everywhere.
    """
    src = audio_abspath(segment_id)
    if src is None:
        return None
    try:
        start_s, end_s = float(start_s), float(end_s)
    except (TypeError, ValueError):
        return None
    if end_s <= start_s:
        return None
    duration = _probe_duration_s(src)
    start = max(0.0, start_s - CLIP_PRE_ROLL_S)
    end = end_s + CLIP_TAIL_PAD_S
    if duration:
        end = min(end, duration)
    if end <= start:
        return None
    clip_dir = ARCHIVE_DIR.parent / "audio-clips"
    clip_dir.mkdir(parents=True, exist_ok=True)
    out = clip_dir / f"{segment_id}-{int(start * 1000)}-{int(end * 1000)}.wav"
    if out.exists():
        return out
    try:
        res = subprocess.run(
            [
                "ffmpeg", "-v", "error", "-ss", f"{start:.3f}", "-i", str(src),
                "-t", f"{end - start:.3f}", "-ac", "1", "-ar", "16000",
                str(out),
            ],
            capture_output=True, timeout=120, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0 or not out.exists():
        out.unlink(missing_ok=True)
        return None
    return out


def _touch_activity(
    channel_id: str,
    *,
    audio_ms: int | None = None,
    decoded_ms: int | None = None,
) -> None:
    """Record channel liveness: last audio heard / last audio decoded.

    Tracked separately from incident activity on purpose (legacy
    lesson): a quiet-but-live channel and a dead receiver look identical
    in the incident stream, but not here. status() turns these into the
    per-channel silence state an external watchdog polls.
    """
    now_ms = int(time.time() * 1000)
    with open_db() as con:
        row = con.execute(
            "SELECT last_audio_ms, last_decoded_ms FROM channel_activity"
            " WHERE channel_id = ?",
            (channel_id,),
        ).fetchone()
        last_audio = row["last_audio_ms"] if row else None
        last_decoded = row["last_decoded_ms"] if row else None
        if audio_ms is not None:
            last_audio = max(last_audio or 0, int(audio_ms)) or None
        if decoded_ms is not None:
            last_decoded = max(last_decoded or 0, int(decoded_ms)) or None
        con.execute(
            "INSERT INTO channel_activity"
            " (channel_id, last_audio_ms, last_decoded_ms, updated_ms)"
            " VALUES (?, ?, ?, ?)"
            " ON CONFLICT(channel_id) DO UPDATE SET"
            " last_audio_ms = excluded.last_audio_ms,"
            " last_decoded_ms = excluded.last_decoded_ms,"
            " updated_ms = excluded.updated_ms",
            (channel_id, last_audio, last_decoded, now_ms),
        )
        con.commit()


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
    _touch_activity(channel_id, audio_ms=started_at_ms)

    if transcribe:
        _transcribe_segment(segment_id, ARCHIVE_DIR / final_rel)
    rec = get_segment(segment_id)
    return {**(rec or {}), "duplicate": False}


def _transcribe_segment(segment_id: int, audio_path: Path) -> bool:
    """One transcription attempt for an archived segment.

    On success the record gains: the cleaned transcript (hygiene
    applied, actions logged), the verbatim raw transcript, the real
    confidence summary, the sensitivity flag, and parsed_json — plus a
    last-decoded heartbeat for its channel. On failure the attempt is
    booked (transcribe_attempts, next_retry_ms per retry_delay_s) and
    False is returned; the audio stays archived either way — a call is
    never lost because Whisper was down.
    """
    with open_db() as con:
        row = con.execute(
            "SELECT channel_id, started_at_ms, transcribe_attempts"
            " FROM audio_segments WHERE id = ?",
            (segment_id,),
        ).fetchone()
    if row is None:
        return False
    prompt = build_whisper_prompt()
    result = _call_transcriber(audio_path, prompt)
    now_ms = int(time.time() * 1000)
    if result is None:
        attempts = int(row["transcribe_attempts"] or 0) + 1
        delay = retry_delay_s(attempts)
        with open_db() as con:
            con.execute(
                "UPDATE audio_segments SET transcribe_attempts = ?,"
                " next_retry_ms = ? WHERE id = ?",
                (
                    attempts,
                    now_ms + delay * 1000 if delay is not None else None,
                    segment_id,
                ),
            )
            con.commit()
        return False
    from app import audio_hygiene

    raw_text = result.get("text") or ""
    raw_segments = result.get("segments") or []
    cleaned_segments, actions = audio_hygiene.clean_segments(
        raw_segments, prompt=prompt
    )
    cleaned_text = " ".join(
        s["text"] for s in cleaned_segments if s.get("text")
    ).strip()
    confidence = audio_hygiene.summarize_confidence(raw_segments)
    sensitivity = audio_hygiene.detect_sensitivity(cleaned_text or raw_text)
    parsed = _parse_transcript(cleaned_text) if cleaned_text else None
    with open_db() as con:
        con.execute(
            "UPDATE audio_segments SET status = 'transcribed', transcript = ?,"
            " transcript_raw = ?, transcript_json = ?, hygiene_json = ?,"
            " confidence_json = ?, sensitive = ?, sensitivity_json = ?,"
            " language = ?, whisper_model = ?, parsed_json = ?,"
            " next_retry_ms = NULL WHERE id = ?",
            (
                cleaned_text or None,
                raw_text or None,
                json.dumps(cleaned_segments),
                json.dumps(actions),
                json.dumps(confidence),
                1 if sensitivity["sensitive"] else 0,
                json.dumps(sensitivity),
                result.get("language"),
                result.get("model"),
                json.dumps(parsed) if parsed else None,
                segment_id,
            ),
        )
        con.commit()
    _touch_activity(row["channel_id"], decoded_ms=int(row["started_at_ms"]))
    return True


def backfill_transcripts(limit: int = 50) -> int:
    """Operator escalation: transcribe archived-but-untranscribed
    segments regardless of the retry schedule. Returns the count newly
    transcribed."""
    with open_db() as con:
        rows = con.execute(
            "SELECT id, audio_relpath FROM audio_segments"
            " WHERE status = 'archived' ORDER BY started_at_ms LIMIT ?",
            (int(limit),),
        ).fetchall()
    done = 0
    for row in rows:
        path = ARCHIVE_DIR / row["audio_relpath"]
        if path.exists() and _transcribe_segment(int(row["id"]), path):
            done += 1
    return done


def retry_due_transcripts(limit: int = 50) -> int:
    """Automatic path: retry only the segments whose backoff has come
    due (next_retry_ms set and <= now). Returns the count transcribed."""
    now_ms = int(time.time() * 1000)
    with open_db() as con:
        rows = con.execute(
            "SELECT id, audio_relpath FROM audio_segments"
            " WHERE status = 'archived' AND next_retry_ms IS NOT NULL"
            " AND next_retry_ms <= ? ORDER BY started_at_ms LIMIT ?",
            (now_ms, int(limit)),
        ).fetchall()
    done = 0
    for row in rows:
        path = ARCHIVE_DIR / row["audio_relpath"]
        if path.exists() and _transcribe_segment(int(row["id"]), path):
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
    """main.py loop: pick up receiver drops every SCAN_INTERVAL_S, and
    retry transcriptions whose backoff has come due."""
    while True:
        try:
            res = await asyncio.to_thread(scan_ingest_dir)
            if res["ingested"] or res["errors"]:
                log.info("audio_archive scan: %s", res)
            retried = await asyncio.to_thread(retry_due_transcripts)
            if retried:
                log.info("audio_archive retry: %s transcribed", retried)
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


def silence_threshold_s() -> int:
    """Seconds without a decoded call before a channel is 'silent'.

    Read from the environment on every call so an operator (or a test)
    can retune the watchdog contract without a restart.
    """
    try:
        return max(0, int(os.getenv("AUDIO_SILENCE_THRESHOLD_S", "3600")))
    except ValueError:
        return 3600


def _silence_state(
    encrypted: bool,
    last_audio_ms: int | None,
    last_decoded_ms: int | None,
    now_ms: int,
    threshold_s: int,
) -> tuple[str, float | None]:
    """The per-channel silence state an external watchdog acts on.

    States: encrypted (no audio can ever exist) / waiting_on_receiver
    (no audio yet) / awaiting_transcription (audio heard, none decoded
    yet) / ok / silent (decoded audio exists but nothing new for
    longer than the threshold). The archive reports silence; it never
    heals silently and tells no one — that was the legacy pipeline's
    fatal flaw.
    """
    if encrypted:
        return "encrypted", None
    if last_audio_ms is None:
        return "waiting_on_receiver", None
    if last_decoded_ms is None:
        return "awaiting_transcription", None
    silent_for = max(0.0, (now_ms - last_decoded_ms) / 1000)
    return ("silent" if silent_for > threshold_s else "ok"), round(silent_for, 1)


def status() -> dict[str, Any]:
    now_ms = int(time.time() * 1000)
    threshold = silence_threshold_s()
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
        activity = {
            r["channel_id"]: r
            for r in con.execute(
                "SELECT channel_id, last_audio_ms, last_decoded_ms"
                " FROM channel_activity"
            ).fetchall()
        }
        # Archives that predate the heartbeat table: derive liveness
        # from the segments themselves rather than reporting amnesia.
        derived = {
            r["channel_id"]: r
            for r in con.execute(
                "SELECT channel_id, MAX(started_at_ms) AS last_audio,"
                " MAX(CASE WHEN status = 'transcribed'"
                "     THEN started_at_ms END) AS last_decoded"
                " FROM audio_segments GROUP BY channel_id"
            ).fetchall()
        }
    chans = channels()
    silent_channels: list[str] = []
    awaiting_channels: list[str] = []
    for ch in chans:
        cid = ch["channel_id"]
        ch["archived_segments"] = by_channel.get(cid, 0)
        act = activity.get(cid)
        d = derived.get(cid)
        last_audio = (act["last_audio_ms"] if act else None) or (
            d["last_audio"] if d else None
        )
        last_decoded = (act["last_decoded_ms"] if act else None) or (
            d["last_decoded"] if d else None
        )
        state, silent_for = _silence_state(
            bool(ch["encrypted"]), last_audio, last_decoded, now_ms, threshold
        )
        ch["heartbeat"] = {
            "last_audio_ms": last_audio,
            "last_decoded_ms": last_decoded,
            "silence_state": state,
            "silent_for_s": silent_for,
            "silence_threshold_s": threshold,
        }
        if state == "silent":
            silent_channels.append(cid)
        elif state == "awaiting_transcription":
            awaiting_channels.append(cid)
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
        # Watchdog contract (docs/AUDIO-ARCHIVE.md): poll this object.
        # A channel in silent_channels has produced no decoded audio
        # for longer than silence_threshold_s — that is the alarm the
        # legacy pipeline never raised. The archive does not page
        # anyone itself; raising the alarm is the watchdog's job.
        "watchdog": {
            "silence_threshold_s": threshold,
            "silent_channels": silent_channels,
            "awaiting_transcription_channels": awaiting_channels,
        },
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
