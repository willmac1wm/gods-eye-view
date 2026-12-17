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

A report may name an AREA instead of giving a position — a local
water (Delaware Bay) or a world sea/strait (Black Sea, Strait of
Hormuz, …; NAMED_AREAS below). The store resolves the name to the
area's centre and stamps the record with the area's characteristic
radius (`area_radius_nm`): the probability circle for an area report
starts at the named area's own scale, however large that is.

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
from typing import Any, NamedTuple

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

class NamedArea(NamedTuple):
    """A named water a report can reference instead of a position.

    lat/lon is the area's centre and radius_nm its CHARACTERISTIC
    RADIUS: the circle, drawn at the centre, that honestly covers the
    named area (the basis is noted beside each entry). An area
    report's probability circle starts at this radius — when all a
    report can say is "somewhere in the Black Sea", the circle is the
    size of the Black Sea (William's direction, Dec 15, 2026: a
    sea/strait-scale report is good enough to place a probability
    circle, sized to the area named). Centres and radii are
    probability-circle parameters, not navigation references.
    """

    lat: float
    lon: float
    radius_nm: float


# Named waters a report can reference instead of a position: the local
# Cape May / Delaware Bay waters, plus the major world straits, seas
# and chokepoints a naval report would name.
NAMED_AREAS: dict[str, NamedArea] = {
    # --- Local waters (centres as originally surveyed) ---
    # The bay is ~45 nm long (mouth to the C&D Canal) and ~25 nm
    # across at the mouth.
    "delaware bay": NamedArea(38.98, -75.08, 25),
    # The entrance between the capes and the breakwaters, ~12 nm across.
    "delaware bay entrance": NamedArea(38.85, -75.02, 10),
    # The breakwater anchorage off Cape Henlopen.
    "delaware breakwater": NamedArea(38.80, -75.05, 4),
    # The designated anchorage area in the bay mouth.
    "big stone anchorage": NamedArea(38.93, -75.12, 6),
    # The river from the bay head to Philadelphia is ~75 nm of
    # channel; 45 nm from the Wilmington reach covers it.
    "delaware river": NamedArea(39.32, -75.58, 45),
    "cape may harbor": NamedArea(38.953, -74.905, 2),
    "cape may inlet": NamedArea(38.935, -74.865, 2),
    # The canal itself is ~3 nm long.
    "cape may canal": NamedArea(38.975, -74.945, 3),
    "hereford inlet": NamedArea(39.045, -74.79, 3),
    # An unbounded offshore working area, not a bounded water: 20 nm
    # is a nominal offshore box and is documented as such.
    "atlantic ocean off cape may": NamedArea(38.88, -74.72, 20),
    "ocean city inlet": NamedArea(39.285, -74.565, 2),
    "great egg harbor inlet": NamedArea(39.30, -74.55, 3),
    # --- World straits, seas and chokepoints ---
    # ~90 nm of channel between the Gulf of Oman and the Gulf,
    # 21-52 nm wide; 50 nm from the narrows centre (Musandam-Qeshm)
    # covers the strait's navigational core.
    "strait of hormuz": NamedArea(26.55, 56.25, 50),
    # ~640 nm west-east (Romanian coast to Batumi), ~330 nm
    # north-south; 350 nm from mid-sea reaches every shore.
    "black sea": NamedArea(43.8, 34.8, 350),
    # ~540 nm from Kuwait to the Strait of Hormuz, up to ~180 nm wide.
    "persian gulf": NamedArea(26.9, 51.8, 275),
    # The same water under its other common name.
    "arabian gulf": NamedArea(26.9, 51.8, 275),
    # ~1,200 nm from Suez to Bab el-Mandeb, up to ~190 nm wide;
    # 625 nm from mid-sea reaches both ends.
    "red sea": NamedArea(21.0, 38.2, 625),
    # The strait is ~60 nm long and ~18 nm at its narrowest.
    "bab el-mandeb": NamedArea(12.5, 43.5, 30),
    # ~480 nm from Bab el-Mandeb to Cape Guardafui, up to ~170 nm wide.
    "gulf of aden": NamedArea(12.2, 47.3, 250),
    # The basin between Socotra, the Makran coast and India's west
    # coast, ~1,500 nm across.
    "arabian sea": NamedArea(12.5, 64.5, 850),
    # East of Crete to the Levant coast is ~610 nm; 400 nm from
    # mid-basin reaches Crete, Cyprus, Egypt and the Levant.
    "eastern mediterranean": NamedArea(34.5, 29.5, 400),
    # ~380 nm from the Macedonian coast to Crete, ~200 nm wide.
    "aegean sea": NamedArea(38.2, 25.3, 200),
    # ~190 nm long, 70-120 nm wide; 130 nm from mid-strait reaches
    # both ends.
    "taiwan strait": NamedArea(24.9, 119.2, 130),
    # ~1,900 nm from the Taiwan Strait approaches to Singapore;
    # 900 nm from mid-sea reaches Singapore and the Luzon Strait.
    "south china sea": NamedArea(12.0, 114.0, 900),
    # The Yangtze mouth to Kyushu is ~700 nm NE-SW; 375 nm reaches
    # the Osumi Strait, the Yangtze and northern Taiwan.
    "east china sea": NamedArea(28.5, 125.5, 375),
    # ~500 nm from Phuket to Singapore, 25-150 nm wide; 275 nm from
    # mid-strait reaches both ends.
    "strait of malacca": NamedArea(4.6, 101.2, 275),
    # With the Gulfs of Finland and Bothnia, ~900 nm from the Danish
    # straits to the Bothnian Bay head; 450 nm from mid-Baltic
    # reaches Kiel, St Petersburg and the Bothnian head.
    "baltic sea": NamedArea(58.8, 20.5, 450),
    # ~600 nm from the Dover Strait to Shetland, up to ~400 nm wide.
    "north sea": NamedArea(56.2, 3.0, 350),
    # ~305 nm from Land's End to the Dover Strait, 20-130 nm wide.
    "english channel": NamedArea(50.5, -1.9, 175),
    # The Greenland-Iceland-UK barrier: the Denmark Strait and the
    # Iceland-Faroe-Scotland passages; 550 nm from south of Iceland
    # reaches E Greenland and N Scotland.
    "giuk gap": NamedArea(63.0, -20.0, 550),
    # ~45 nm wide between the capes, with ~100 nm of approaches
    # north-south.
    "bering strait": NamedArea(65.8, -169.0, 50),
    # ~1,500 nm from the Lesser Antilles to the Yucatan Channel,
    # ~750 nm north-south; 850 nm from mid-sea reaches Grenada and
    # the Yucatan Channel.
    "caribbean sea": NamedArea(15.0, -75.0, 850),
    # ~850 nm from the Florida Straits to the Bay of Campeche,
    # ~700 nm north-south; 525 nm reaches Veracruz and the Straits.
    "gulf of mexico": NamedArea(24.8, -89.5, 525),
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
    area_radius_nm = None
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
        named = NAMED_AREAS[area]
        lat, lon = named.lat, named.lon
        # The named area's own scale rides with the record: it is the
        # starting radius of this report's probability circle.
        area_radius_nm = named.radius_nm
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
        "area_radius_nm": area_radius_nm,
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
                area_radius_nm REAL,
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
        # Stores written before named areas carried a characteristic
        # radius lack the column; add it in place.
        columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(vessel_reports)")
        }
        if "area_radius_nm" not in columns:
            conn.execute(
                "ALTER TABLE vessel_reports ADD COLUMN area_radius_nm REAL"
            )


_COLUMNS = (
    "vessel_key, vessel, reported_at_ms, reported_at, lat, lon, area, "
    "area_radius_nm, position_kind, course_deg, speed_kt, source, "
    "source_ref, text, uncertainty_nm, origin, ingested_at_ms"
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
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                record["vessel_key"],
                record["vessel"],
                record["reported_at_ms"],
                record["reported_at"],
                record["lat"],
                record["lon"],
                record["area"],
                record["area_radius_nm"],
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
