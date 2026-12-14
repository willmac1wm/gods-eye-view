"""quake_watch.py — USGS earthquake watcher for Cape Dispatch.

Built 2026-12-14. Background event watcher (not a map layer): it polls
the USGS FDSN event service and folds qualifying earthquakes near
Cape May County into news_alerts through the same anomaly contract
the Fire Wire bridge uses (news_ingest.record_alert), so a quake
surfaces through /api/alerts as an event — magnitude, place, time —
and ages out like any other incident.

Access (verified live 2026-12-14 from this VM): the FDSN event
service is keyless, no account, $0 —
  GET https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson
      &eventtype=earthquake&starttime=<2 days ago>&orderby=time
      &latitude=39.15&longitude=-74.85&maxradiuskm=250&minmagnitude=2.5
  GET (same, New Jersey box instead of the circle)
      &minlatitude=38.9&maxlatitude=41.4
      &minlongitude=-75.6&maxlongitude=-73.9&minmagnitude=1.5
USGS data is U.S. public domain. Two queries because one circle
cannot express "smaller quakes matter inside New Jersey": the union
is re-checked against the same thresholds here, so a service-side
surprise cannot widen what alerts.

Thresholds (chosen 2026-12-14 from the service's own counts):
  * M >= 2.5 within 250 km of (39.15, -74.85) — 3 events in 2025,
    10 in 2024-2026 including the M4.8 Tewksbury mainshock.
  * M >= 1.5 inside the New Jersey box above — 16 events in 2025.
  Combined worst case is roughly one alert every few weeks, most of
  them small New Jersey events; every event alerts at most once
  (dedupe below), so an aftershock sequence makes one alert per
  event, never a stream of repeats of the same event.
  Only eventtype 'earthquake' — quarry blasts and other non-earthquake
  catalog entries never alert (the query filters server-side and
  qualifies() re-checks here).

Dedupe / restart behaviour: a small SQLite store (quake_watch.db,
QUAKE_DB_FILE override) remembers every event id already recorded
and the magnitude it carried. A restart never re-alerts history:
events first seen when already older than ALERT_MAX_AGE_S are marked
seen silently, and on the very first poll of an empty store only the
single most recent qualifying event may alert. A later catalog
revision that moves an event's magnitude by >= 0.3 re-records it
once (record_alert updates the existing alert inside its window).

What this is NOT: not a live seismometer trace and not a local
sensor. Raspberry Shake stations and the regional networks feed the
USGS catalog; this watcher reads that catalog. Catalog entries are
automatic and can be revised or deleted by USGS after the fact —
the alert text says so. Nothing here is an official warning; USGS
and county OEM guidance governs protective action.

Polling: every 5 minutes, fixed User-Agent; on any failure the cycle
logs and skips — never a retry burst.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlencode
from urllib.request import Request, urlopen

log = logging.getLogger("sidecar.quake")

FDSN_QUERY_URL = "https://earthquake.usgs.gov/fdsnws/event/1/query"
USER_AGENT = "CapeDispatch/1.0 (quake watch; contact via capemaydispatch.com)"
SOURCE_KIND = "usgs_fdsn"
SOURCE_LABEL = "USGS earthquake catalog (FDSN event service)"

# Alert geography (see module docstring for the counts behind these).
CENTER_LAT, CENTER_LON = 39.15, -74.85
RADIUS_KM = 250.0
MIN_MAG_RADIUS = 2.5
NJ_BOX = {"min_lat": 38.9, "max_lat": 41.4, "min_lon": -75.6, "max_lon": -73.9}
MIN_MAG_NJ = 1.5

# Reference point for "how far from home" in alert text:
# Cape May Court House, the county seat (same centroid the Fire Wire
# bridge uses in sidecar/app/firewire_group.py).
HOME_LAT, HOME_LON = 39.0850, -74.8300

POLL_S = 300
LOOKBACK_S = 2 * 24 * 3600
ALERT_MAX_AGE_S = 24 * 3600
REVISION_DELTA = 0.3


def _db_path() -> Path:
    override = os.environ.get("QUAKE_DB_FILE")
    if override:
        return Path(override)
    return Path(__file__).resolve().parents[1] / "data" / "quake_watch.db"


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def in_nj_box(lat: float, lon: float) -> bool:
    return (
        NJ_BOX["min_lat"] <= lat <= NJ_BOX["max_lat"]
        and NJ_BOX["min_lon"] <= lon <= NJ_BOX["max_lon"]
    )


def qualifies(mag: float | None, lat: float, lon: float, ev_type: str) -> bool:
    """The alert thresholds, applied to one catalog event. Pure."""
    if ev_type != "earthquake" or mag is None:
        return False
    if mag >= MIN_MAG_RADIUS and haversine_km(CENTER_LAT, CENTER_LON, lat, lon) <= RADIUS_KM:
        return True
    return mag >= MIN_MAG_NJ and in_nj_box(lat, lon)


def severity_for(mag: float) -> str:
    if mag >= 4.5:
        return "critical"
    if mag >= 3.5:
        return "high"
    if mag >= 2.5:
        return "moderate"
    return "low"


def parse_events(geojson: dict[str, Any]) -> list[dict[str, Any]]:
    """One FDSN GeoJSON response -> normalized qualifying events.
    Pure: no network, no clock. Non-qualifying rows are dropped."""
    events = []
    for f in geojson.get("features") or []:
        p = f.get("properties") or {}
        coords = (f.get("geometry") or {}).get("coordinates") or []
        if len(coords) < 2:
            continue
        lon, lat = coords[0], coords[1]
        depth_km = coords[2] if len(coords) > 2 else None
        mag = p.get("mag")
        if not qualifies(mag, lat, lon, str(p.get("type") or "")):
            continue
        events.append(
            {
                "id": str(f.get("id") or p.get("ids") or ""),
                "mag": float(mag),
                "mag_type": p.get("magType"),
                "place": str(p.get("place") or "location not stated"),
                "title": str(p.get("title") or ""),
                "time_ms": int(p.get("time") or 0),
                "updated_ms": int(p.get("updated") or 0),
                "lat": float(lat),
                "lon": float(lon),
                "depth_km": float(depth_km) if depth_km is not None else None,
                "felt": p.get("felt"),
                "tsunami": int(p.get("tsunami") or 0),
                "status": str(p.get("status") or ""),
                "url": str(p.get("url") or ""),
            }
        )
    events.sort(key=lambda e: e["time_ms"], reverse=True)
    return [e for e in events if e["id"]]


def _et_label(time_ms: int) -> str:
    """Event time as 'Mon Dec 14, 2026, 3:42 PM ET' (UTC fallback)."""
    dt = datetime.fromtimestamp(time_ms / 1000, tz=timezone.utc)
    try:
        from zoneinfo import ZoneInfo

        local = dt.astimezone(ZoneInfo("America/New_York"))
        return local.strftime("%a %b %-d, %Y, %-I:%M %p ET")
    except Exception:  # noqa: BLE001 — tzdata missing: stay truthful in UTC
        return dt.strftime("%a %b %d, %Y, %H:%M UTC")


def event_to_alert(ev: dict[str, Any]) -> dict[str, Any]:
    """Normalized event -> news_alerts anomaly, the shape
    news_ingest.record_alert() takes (same contract as
    firewire_group.incident_to_alert)."""
    mag = ev["mag"]
    dist_mi = haversine_km(HOME_LAT, HOME_LON, ev["lat"], ev["lon"]) / 1.60934
    bits = [
        f"M{mag:g} earthquake — {ev['place']}, at {_et_label(ev['time_ms'])}.",
    ]
    if ev.get("depth_km") is not None:
        bits.append(f"Depth {ev['depth_km']:g} km.")
    bits.append(f"About {dist_mi:.0f} mi from Cape May Court House.")
    if ev.get("felt"):
        bits.append(f"{ev['felt']} felt reports to USGS (Did You Feel It?).")
    if ev.get("tsunami"):
        bits.append(
            "USGS flags this event for tsunami evaluation — check tsunami.gov."
        )
    bits.append(
        "Catalog: USGS National Earthquake Information Center via the "
        "FDSN event service. Network event data — not a reading from a "
        "local seismometer; automatic catalog entries can be revised. "
        "Not an official warning; follow USGS and Cape May County OEM "
        "guidance."
    )
    published = datetime.fromtimestamp(
        ev["time_ms"] / 1000, tz=timezone.utc
    ).isoformat()
    return {
        "rule_id": "quake_watch",
        "severity": severity_for(mag),
        "incident_key": f"quake-{ev['id']}",
        "title": f"M{mag:g} earthquake — {ev['place']}",
        "summary": " ".join(bits),
        "items": [
            {
                "publisher": "U.S. Geological Survey",
                "source_name": "USGS",
                "title": ev["title"] or f"M{mag:g} — {ev['place']}",
                "url": ev["url"],
                "pub_ms": ev["time_ms"],
                "published": published,
            }
        ],
        "source_ids": [SOURCE_KIND],
        "urls": [ev["url"]] if ev["url"] else [],
    }


def _init_db(con: sqlite3.Connection) -> None:
    con.execute(
        "CREATE TABLE IF NOT EXISTS seen_events ("
        " event_id TEXT PRIMARY KEY, mag REAL NOT NULL, recorded_at INTEGER NOT NULL)"
    )
    con.commit()


def _seen(con: sqlite3.Connection) -> dict[str, float]:
    _init_db(con)
    return {row[0]: row[1] for row in con.execute("SELECT event_id, mag FROM seen_events")}


def _mark_seen(con: sqlite3.Connection, ev: dict[str, Any], now_s: int) -> None:
    con.execute(
        "INSERT INTO seen_events (event_id, mag, recorded_at) VALUES (?, ?, ?)"
        " ON CONFLICT(event_id) DO UPDATE SET mag = excluded.mag,"
        " recorded_at = excluded.recorded_at",
        (ev["id"], ev["mag"], now_s),
    )
    con.commit()


def query_urls(now_s: int) -> list[str]:
    """The two FDSN queries for one poll (circle + NJ box)."""
    start = datetime.fromtimestamp(now_s - LOOKBACK_S, tz=timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%S"
    )
    common = {
        "format": "geojson",
        "eventtype": "earthquake",
        "starttime": start,
        "orderby": "time",
    }
    circle = {
        **common,
        "latitude": CENTER_LAT,
        "longitude": CENTER_LON,
        "maxradiuskm": RADIUS_KM,
        "minmagnitude": MIN_MAG_RADIUS,
    }
    box = {
        **common,
        "minlatitude": NJ_BOX["min_lat"],
        "maxlatitude": NJ_BOX["max_lat"],
        "minlongitude": NJ_BOX["min_lon"],
        "maxlongitude": NJ_BOX["max_lon"],
        "minmagnitude": MIN_MAG_NJ,
    }
    return [
        f"{FDSN_QUERY_URL}?{urlencode(circle)}",
        f"{FDSN_QUERY_URL}?{urlencode(box)}",
    ]


def _fetch_json(url: str) -> dict[str, Any]:
    req = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urlopen(req, timeout=20) as resp:  # noqa: S310 — fixed USGS host
        return json.loads(resp.read().decode("utf-8"))


def poll_once(
    now_s: int | None = None,
    fetch=_fetch_json,
    db_path: Path | None = None,
) -> dict[str, int]:
    """One poll: fetch both queries, record alerts for qualifying
    events not already handled. Returns counts. Raises on fetch
    failure (the loop logs and skips the cycle)."""
    from app import news_ingest  # local import: avoids a cycle

    now_s = int(now_s if now_s is not None else time.time())
    merged: dict[str, dict[str, Any]] = {}
    for url in query_urls(now_s):
        for ev in parse_events(fetch(url)):
            merged[ev["id"]] = ev
    events = sorted(merged.values(), key=lambda e: e["time_ms"], reverse=True)

    path = db_path or _db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), timeout=10)
    counts = {"new": 0, "updated": 0, "skipped": 0, "seen": 0}
    try:
        seen = _seen(con)
        first_run = not seen
        alerted_this_run = False
        for ev in events:
            prior_mag = seen.get(ev["id"])
            if prior_mag is not None:
                if abs(ev["mag"] - prior_mag) >= REVISION_DELTA:
                    result = news_ingest.record_alert(
                        event_to_alert(ev), now_s=now_s
                    )
                    counts["updated" if result else "skipped"] += 1
                    _mark_seen(con, ev, now_s)
                else:
                    counts["seen"] += 1
                continue
            age = now_s - ev["time_ms"] / 1000
            # History is marked seen silently: only fresh events alert,
            # and a cold start alerts at most the newest one.
            if age <= ALERT_MAX_AGE_S and not (first_run and alerted_this_run):
                result = news_ingest.record_alert(event_to_alert(ev), now_s=now_s)
                if result == "new":
                    counts["new"] += 1
                    alerted_this_run = True
                elif result == "updated":
                    counts["updated"] += 1
                    alerted_this_run = True
                else:
                    counts["skipped"] += 1
            else:
                counts["skipped"] += 1
            _mark_seen(con, ev, now_s)
    finally:
        con.close()
    return counts


def status() -> dict[str, Any]:
    path = _db_path()
    if not path.exists():
        return {
            "ok": False,
            "source": SOURCE_KIND,
            "source_label": SOURCE_LABEL,
            "db_file": str(path),
            "events_tracked": 0,
            "note": "No quake watcher store yet — the watcher has not "
            "completed a poll.",
        }
    con = sqlite3.connect(str(path), timeout=10)
    try:
        _init_db(con)
        rows = con.execute("SELECT COUNT(*), MAX(recorded_at) FROM seen_events").fetchone()
    finally:
        con.close()
    return {
        "ok": True,
        "source": SOURCE_KIND,
        "source_label": SOURCE_LABEL,
        "db_file": str(path),
        "events_tracked": rows[0] or 0,
        "last_poll_recorded_at": rows[1],
        "thresholds": {
            "radius_km": RADIUS_KM,
            "min_mag_radius": MIN_MAG_RADIUS,
            "min_mag_nj_box": MIN_MAG_NJ,
        },
    }


async def _background_refresher() -> None:
    """Sidecar loop: poll FDSN every 5 minutes and fold qualifying
    earthquakes into news_alerts. A failed cycle logs and waits for
    the next one — it never retries in a burst."""
    while True:
        try:
            counts = await asyncio.to_thread(poll_once)
            if counts["new"] or counts["updated"]:
                log.info(
                    "quake watch: %s new, %s updated alert(s)",
                    counts["new"],
                    counts["updated"],
                )
        except Exception:  # noqa: BLE001 — a bad cycle must never kill the loop
            log.exception("quake watch poll failed")
        await asyncio.sleep(POLL_S)
