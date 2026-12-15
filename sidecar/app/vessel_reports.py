"""vessel_reports.py — reported-vessel store for the sidecar.

Some vessels — Navy warships above all — do not broadcast AIS, so no
live feed can place them. What exists instead are REPORTS: a sighting,
an official release, a radio call, a news item — a source that places a
vessel at or near a position at a time. This module is the receiving
door for those reports and the store behind them. It does NOT compute
positions: it validates and keeps the reports, one per vessel (a newer
report replaces the older one), and serves the still-current set to
the Node app, which computes the estimated position + probability
circle for the map (server/providers/local/reportedVessels.js).

A report is never a live position and this store never presents it as
one: every record keeps its source label and report time attached, and
reports older than the TTL (default 48 h) stop being served.

Report shape (schema 'vessel-report/1'):

  {
    "vessel": "USCGC Spencer (WMEC 905)",   # as reported; a class or
                                            # "Unidentified government
                                            # vessel" is acceptable
    "reported_at": "2026-12-14T19:00:00Z",  # ISO 8601 UTC (or epoch s)
    "lat": 38.95, "lon": -74.90,            # a reported position ...
    "area": "Delaware Bay",                 # ... or a named area
    "course_deg": 90, "speed_kt": 12,       # optional, as reported
    "source": "USCG Sector Delaware Bay release",   # who/what reported
    "source_ref": "https://…",              # optional reference
    "text": "…",                            # optional source text
    "uncertainty_nm": 8                     # optional, as reported
  }

Ingest paths:
  * POST /api/vessel-reports on the sidecar (loopback operator door —
    the sidecar is never exposed directly; the Node app does not proxy
    this POST, so reports are entered on the host by an operator or a
    local tool, never from the public internet).
  * The drop folder: write a .json file (one report object, or a list
    of them) into VESSEL_REPORTS_INGEST_DIR and the background scanner
    picks it up within a minute. Processed files move to processed/,
    rejected files to errors/ with the reason kept in the log — one bad
    drop never stalls the scan (the audio_archive pattern).

Env:
  VESSEL_REPORTS_DB_FILE     store path (default:
                             sidecar/data/vessel_reports.db — own file,
                             like lightning_watch.db, never the news DB)
  VESSEL_REPORTS_INGEST_DIR  drop folder (default:
                             sidecar/data/vessel-reports-ingest/)
  VESSEL_REPORTS_TTL_HOURS   report lifetime (default 48)
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger("sidecar.vessel_reports")

REPORT_SCHEMA = "vessel-report/1"
FEED_SCHEMA = "vessel-reports/1"

_SIDECAR_DIR = Path(__file__).resolve().parents[1]
DB_FILE = Path(
    os.getenv("VESSEL_REPORTS_DB_FILE", _SIDECAR_DIR / "data" / "vessel_reports.db")
)
INGEST_DIR = Path(
    os.getenv(
        "VESSEL_REPORTS_INGEST_DIR", _SIDECAR_DIR / "data" / "vessel-reports-ingest"
    )
)
TTL_HOURS = float(os.getenv("VESSEL_REPORTS_TTL_HOURS", "48"))
SCAN_INTERVAL_S = 60

# Named local waters a report can reference instead of a position.
# Centres are APPROXIMATE area centres for probability-circle purposes
# (an area report starts with a wide default uncertainty in the Node
# model); they are not navigation references.
NAMED_AREAS: dict[str, tuple[float, float]] = {
    "delaware bay": (38.98, -75.08),
    "delaware bay entrance": (38.85, -75.02),
    "delaware breakwater": (38.80, -75.05),
    "big stone anchorage": (38.93, -75.12),
    "delaware river": (39.32, -75.58),
    "cape may harbor": (38.953, -74.905),
    "cape may inlet": (38.935, -74.865),
    "cape may canal": (38.975, -74.945),
    "hereford inlet": (39.045, -74.79),
    "atlantic ocean off cape may": (38.88, -74.72),
    "ocean city inlet": (39.285, -74.565),
    "great egg harbor inlet": (39.30, -74.55),
}

_WS = re.compile(r"\s+")


def vessel_key(name: str) -> str:
    """Stable identity for 'the same vessel' across reports."""
    return _WS.sub(" ", str(name or "").strip().lower())


def _parse_reported_at(value: Any) -> int:
    """ISO 8601 (Z or offset) or epoch seconds -> epoch ms."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        seconds = float(value)
        if seconds > 1e12:  # already ms
            seconds /= 1000.0
        return int(seconds * 1000)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            raise ValueError("reported_at is empty")
        try:
            return int(float(text) * 1000) if text.replace(".", "", 1).isdigit() else _iso(text)
        except ValueError:
            raise ValueError(f"reported_at is not a recognisable time: {value!r}")
    raise ValueError("reported_at is required (ISO 8601 UTC or epoch seconds)")


def _iso(text: str) -> int:
    dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def _num(value: Any, field: str) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{field} is not a number: {value!r}")


def validate_report(payload: Any, *, now_ms: int | None = None) -> dict[str, Any]:
    """Validate one report payload; return the normalised record.

    Raises ValueError with an operator-readable reason on any problem.
    """
    if not isinstance(payload, dict):
        raise ValueError("a report must be a JSON object")
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms

    vessel = _WS.sub(" ", str(payload.get("vessel") or "").strip())
    if not vessel:
        raise ValueError("vessel is required (the name or identity as reported)")
    if len(vessel) > 120:
        raise ValueError("vessel is too long (max 120 characters)")

    source = _WS.sub(" ", str(payload.get("source") or "").strip())
    if not source:
        raise ValueError("source is required (who or what reported this)")
    if len(source) > 200:
        raise ValueError("source is too long (max 200 characters)")

    reported_ms = _parse_reported_at(payload.get("reported_at"))
    if reported_ms > now_ms + 3600_000:
        raise ValueError("reported_at is more than an hour in the future")
    if now_ms - reported_ms > TTL_HOURS * 3600_000:
        raise ValueError(
            f"report is already older than the {TTL_HOURS:g} h lifetime and would never be shown"
        )

    lat = _num(payload.get("lat"), "lat")
    lon = _num(payload.get("lon"), "lon")
    area_raw = _WS.sub(" ", str(payload.get("area") or "").strip())
    area = area_raw.lower() or None
    position_kind = None
    if lat is not None or lon is not None:
        if lat is None or lon is None:
            raise ValueError("lat and lon must be given together")
        if not -90 <= lat <= 90:
            raise ValueError(f"lat out of range: {lat}")
        if not -180 <= lon <= 180:
            raise ValueError(f"lon out of range: {lon}")
        position_kind = "position"
    elif area:
        if area not in NAMED_AREAS:
            known = ", ".join(sorted(NAMED_AREAS))
            raise ValueError(f"unknown area {area_raw!r}; known areas: {known}")
        lat, lon = NAMED_AREAS[area]
        position_kind = "area"
    else:
        raise ValueError("a report needs a position (lat + lon) or a named area")

    course = _num(payload.get("course_deg"), "course_deg")
    if course is not None and not 0 <= course < 360:
        raise ValueError(f"course_deg out of range: {course}")
    speed = _num(payload.get("speed_kt"), "speed_kt")
    if speed is not None and not 0 <= speed <= 60:
        raise ValueError(f"speed_kt out of range: {speed}")
    uncertainty = _num(payload.get("uncertainty_nm"), "uncertainty_nm")
    if uncertainty is not None and not 0 < uncertainty <= 200:
        raise ValueError(f"uncertainty_nm out of range: {uncertainty}")

    return {
        "vessel": vessel,
        "vessel_key": vessel_key(vessel),
        "reported_at_ms": reported_ms,
        "reported_at": datetime.fromtimestamp(reported_ms / 1000, timezone.utc)
        .isoformat()
        .replace("+00:00", "Z"),
        "lat": lat,
        "lon": lon,
        "area": area_raw or None,
        "position_kind": position_kind,
        "course_deg": course,
        "speed_kt": speed,
        "source": source,
        "source_ref": (str(payload.get("source_ref")).strip() or None)
        if payload.get("source_ref")
        else None,
        "text": (str(payload.get("text")).strip() or None)
        if payload.get("text")
        else None,
        "uncertainty_nm": uncertainty,
    }


def _connect() -> sqlite3.Connection:
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_FILE)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with _connect() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS vessel_reports (
                vessel_key TEXT PRIMARY KEY,
                vessel TEXT NOT NULL,
                reported_at_ms INTEGER NOT NULL,
                reported_at TEXT NOT NULL,
                lat REAL NOT NULL,
                lon REAL NOT NULL,
                area TEXT,
                position_kind TEXT NOT NULL,
                course_deg REAL,
                speed_kt REAL,
                source TEXT NOT NULL,
                source_ref TEXT,
                text TEXT,
                uncertainty_nm REAL,
                origin TEXT NOT NULL,
                ingested_at_ms INTEGER NOT NULL
            )
            """
        )


_COLUMNS = (
    "vessel_key, vessel, reported_at_ms, reported_at, lat, lon, area, "
    "position_kind, course_deg, speed_kt, source, source_ref, text, "
    "uncertainty_nm, origin, ingested_at_ms"
)


def ingest_report(
    payload: Any, *, origin: str = "api", now_ms: int | None = None
) -> tuple[dict[str, Any], bool]:
    """Validate + store one report. Returns (record, replaced).

    One live report per vessel: a report replaces the stored one only
    when it is NEWER; an older report for the same vessel is rejected
    so a stale drop can never rewind the picture.
    """
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    record = validate_report(payload, now_ms=now_ms)
    init_db()
    with _connect() as conn:
        existing = conn.execute(
            "SELECT reported_at_ms FROM vessel_reports WHERE vessel_key = ?",
            (record["vessel_key"],),
        ).fetchone()
        if existing and existing["reported_at_ms"] >= record["reported_at_ms"]:
            raise ValueError(
                f"a newer report for {record['vessel']!r} is already stored; "
                "this one is stale and was not applied"
            )
        conn.execute(
            f"INSERT OR REPLACE INTO vessel_reports ({_COLUMNS}) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                record["vessel_key"],
                record["vessel"],
                record["reported_at_ms"],
                record["reported_at"],
                record["lat"],
                record["lon"],
                record["area"],
                record["position_kind"],
                record["course_deg"],
                record["speed_kt"],
                record["source"],
                record["source_ref"],
                record["text"],
                record["uncertainty_nm"],
                origin,
                now_ms,
            ),
        )
    return {**record, "origin": origin, "ingested_at_ms": now_ms}, bool(existing)


def active_reports(now_ms: int | None = None) -> list[dict[str, Any]]:
    """Stored reports still inside the TTL window, newest first."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    cutoff = now_ms - int(TTL_HOURS * 3600_000)
    init_db()
    with _connect() as conn:
        rows = conn.execute(
            f"SELECT {_COLUMNS} FROM vessel_reports "
            "WHERE reported_at_ms >= ? ORDER BY reported_at_ms DESC",
            (cutoff,),
        ).fetchall()
    return [dict(row) for row in rows]


def active_payload(now_ms: int | None = None) -> dict[str, Any]:
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    return {
        "schema": FEED_SCHEMA,
        "generated_at": datetime.fromtimestamp(now_ms / 1000, timezone.utc)
        .isoformat()
        .replace("+00:00", "Z"),
        "ttl_hours": TTL_HOURS,
        "reports": active_reports(now_ms),
    }


def status(now_ms: int | None = None) -> dict[str, Any]:
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    init_db()
    with _connect() as conn:
        total = conn.execute("SELECT COUNT(*) AS n FROM vessel_reports").fetchone()["n"]
        last = conn.execute(
            "SELECT MAX(ingested_at_ms) AS m FROM vessel_reports"
        ).fetchone()["m"]
    return {
        "stored": total,
        "active": len(active_reports(now_ms)),
        "ttl_hours": TTL_HOURS,
        "ingest_dir": str(INGEST_DIR),
        "last_ingest_at_ms": last,
        "known_areas": sorted(NAMED_AREAS),
    }


def scan_ingest_dir(now_ms: int | None = None) -> dict[str, Any]:
    """Ingest every .json drop in INGEST_DIR (audio_archive pattern).

    A drop is one report object or a list of them. Successful drops move
    to processed/, failed drops to errors/; one bad drop never stalls
    the scan.
    """
    result: dict[str, Any] = {"scanned": 0, "ingested": 0, "errors": []}
    if not INGEST_DIR.is_dir():
        return result
    processed_dir = INGEST_DIR / "processed"
    errors_dir = INGEST_DIR / "errors"
    for path in sorted(INGEST_DIR.glob("*.json")):
        result["scanned"] += 1
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            items = payload if isinstance(payload, list) else [payload]
            for item in items:
                ingest_report(item, origin="file-drop", now_ms=now_ms)
                result["ingested"] += 1
            processed_dir.mkdir(exist_ok=True)
            path.replace(processed_dir / path.name)
        except Exception as exc:  # one bad drop must not stall the scan
            result["errors"].append({"file": path.name, "error": str(exc)})
            try:
                errors_dir.mkdir(exist_ok=True)
                path.replace(errors_dir / path.name)
            except OSError:
                pass
            log.warning("vessel_reports: rejected drop %s: %s", path.name, exc)
    return result


async def _background_scanner() -> None:
    """main.py loop: pick up file drops every SCAN_INTERVAL_S."""
    while True:
        try:
            res = await asyncio.to_thread(scan_ingest_dir)
            if res["ingested"] or res["errors"]:
                log.info("vessel_reports ingest scan: %s", res)
        except Exception as exc:  # never kill the loop
            log.warning("vessel_reports ingest scan error: %s", exc)
        await asyncio.sleep(SCAN_INTERVAL_S)
