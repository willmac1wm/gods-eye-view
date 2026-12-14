"""firewire_group.py — Fire Wire group incident bridge for the sidecar.

The poller (tools/firewire_poller, running where William's linked
Facebook account lives) reads the Cape May County Fire Wire group
read-only, parses posts + comments with app/dispatch_parse.py, and
writes one feed file (schema 'firewire-group-feed/1'). This module is
the sidecar half of the bridge: it loads that feed, serves the
incidents as map-ready payloads, and records them into news_alerts
through the same anomaly shape dispatch_parse.dispatch_to_anomaly()
produced for share-sheet dispatches — so Fire Wire incidents surface
through the existing /api/alerts plumbing with their source
attribution and post URL attached.

Source ruling (William, 2026-12-13): the Fire Wire group is a usable
source. Every record carries the attribution 'Fire Wire group —
human-posted scanner report', the post author and the post URL.
These are residents' reports of public radio traffic, not an
official CAD feed, and the payloads say so.

Guardrails carried from the Fire Wire spec: the public location is
block-level (the as-reported address stays in location_reported for
the internal record; map payloads and alert text use the rounded
form), no patient details ever appear (the parser extracts none),
and media is link-only — resident video is never copied; publishable
media arrives through the resident submission door (/submit).

Env:
  FIREWIRE_GROUP_FEED_FILE  feed path (default:
                            sidecar/data/firewire_group_feed.json)
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any

FEED_SCHEMA = "firewire-group-feed/1"
SOURCE_KIND = "firewire_group"
SOURCE_LABEL = "Fire Wire group — human-posted scanner report"
GROUP_NAME = "Cape May County Fire Wire"

_FEED_FILE = Path(
    os.environ.get(
        "FIREWIRE_GROUP_FEED_FILE",
        str(Path(__file__).resolve().parents[1] / "data" / "firewire_group_feed.json"),
    )
)

# Municipality centroids: centres of the viewBounds rectangles in
# src/cityPois.js. Precision is honestly labelled 'municipality' —
# the feed carries no address-level geocode.
TOWN_CENTROIDS: dict[str, tuple[float, float]] = {
    "Cape May": (38.9350, -74.9100),
    "Wildwood": (38.9900, -74.8150),
    "Ocean City": (39.2800, -74.5800),
    "Avalon": (39.0850, -74.7350),
    "Stone Harbor": (39.0500, -74.7600),
    "Sea Isle City": (39.1500, -74.6900),
    "Cape May Court House": (39.0850, -74.8300),
    "Wildwood Crest": (38.9750, -74.8300),
    "North Wildwood": (39.0050, -74.7950),
    "Villas": (38.9450, -74.9400),
}

_cache: dict[str, Any] = {"mtime": None, "feed": None}


def feed_path() -> Path:
    return _FEED_FILE


def block_level(location: str) -> str:
    """Round an as-reported location to block level for public use:
    '316 83rd' -> '300 block of 83rd Street'. Locations without a
    leading house number pass through unchanged."""
    loc = (location or "").strip()
    if "block of" in loc.lower():
        return loc  # already block-level as written
    m = re.match(r"^(\d+)\s+(.+)$", loc)
    if not m:
        return loc
    number, street = int(m.group(1)), m.group(2).strip()
    if number < 100:
        return street
    street = re.sub(r"\s+", " ", street)
    # Shore-town posts write bare numbered streets ('316 83rd');
    # those are streets. A named street keeps its name as written.
    if re.fullmatch(r"\d+(?:st|nd|rd|th)", street, re.I):
        street = f"{street} Street"
    return f"{number // 100 * 100} block of {street}"


def load_feed() -> dict[str, Any] | None:
    """Load the poller feed (mtime-cached). None when absent/bad."""
    try:
        mtime = _FEED_FILE.stat().st_mtime
    except OSError:
        return None
    if _cache["mtime"] == mtime and _cache["feed"] is not None:
        return _cache["feed"]
    try:
        feed = json.loads(_FEED_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if feed.get("schema") != FEED_SCHEMA:
        return None
    _cache.update(mtime=mtime, feed=feed)
    return feed


def _payload(incident: dict[str, Any]) -> dict[str, Any]:
    """One feed incident -> the map-ready payload the API serves."""
    town = incident.get("municipality") or ""
    lat, lon = TOWN_CENTROIDS.get(town, (None, None))
    return {
        "id": incident.get("incident_key"),
        "kind": "firewire_incident",
        "call_type": incident.get("call_type"),
        "call_type_label": incident.get("call_type_label"),
        "title": incident.get("title"),
        "municipality": town,
        "location_public": incident.get("location_public"),
        "location_reported": incident.get("location_reported"),
        "lat": lat,
        "lon": lon,
        "geocode_precision": "municipality" if lat is not None else "none",
        "alarm_level": incident.get("alarm_level"),
        "major": bool(incident.get("major")),
        "tier": incident.get("tier", "standard"),
        "major_reasons": incident.get("major_reasons", []),
        "severity": incident.get("severity"),
        "units": incident.get("units", []),
        "special_requests": incident.get("special_requests", []),
        "status": incident.get("status", "reported"),
        "status_progression": incident.get("status_progression", []),
        "first_reported_at": incident.get("first_reported_at"),
        "updated_at": incident.get("updated_at"),
        "source": {
            "kind": SOURCE_KIND,
            "label": SOURCE_LABEL,
            "group": GROUP_NAME,
            "post_url": incident.get("source_post_url"),
            "author": incident.get("source_author"),
            "media": incident.get("media", []),
        },
    }


def incidents(limit: int = 50) -> list[dict[str, Any]]:
    feed = load_feed()
    if not feed:
        return []
    rows = [_payload(i) for i in feed.get("incidents", [])]
    rows.sort(key=lambda r: r.get("updated_at") or "", reverse=True)
    return rows[:limit]


def status() -> dict[str, Any]:
    feed = load_feed()
    if not feed:
        return {
            "ok": False,
            "source": SOURCE_KIND,
            "feed_file": str(_FEED_FILE),
            "feed_present": False,
            "incidents": 0,
            "major": 0,
            "note": "No Fire Wire group feed yet — the poller has not "
            "written one (tools/firewire_poller).",
        }
    rows = feed.get("incidents", [])
    return {
        "ok": True,
        "source": SOURCE_KIND,
        "source_label": SOURCE_LABEL,
        "feed_file": str(_FEED_FILE),
        "feed_present": True,
        "generated_at": feed.get("generated_at"),
        "incidents": len(rows),
        "major": sum(1 for i in rows if i.get("major")),
        "open": sum(1 for i in rows if i.get("status") not in ("under_control", "cleared")),
    }


def incident_to_alert(payload: dict[str, Any]) -> dict[str, Any]:
    """Map-ready payload -> news_alerts anomaly, the shape
    news_ingest.record_alert() takes (same contract as
    dispatch_parse.dispatch_to_anomaly). Block-level location only;
    the source post is linked, never copied."""
    label = payload.get("call_type_label") or "Incident"
    town = payload.get("municipality") or ""
    loc = payload.get("location_public") or ""
    units = ", ".join(u.get("raw", "") for u in payload.get("units", []) if u.get("raw"))
    alarm = payload.get("alarm_level")
    summary_bits = [f"{label} — {loc}, {town}."]
    if alarm:
        summary_bits.append(f"Alarm level {alarm}.")
    if units:
        summary_bits.append(f"Units: {units}.")
    if payload.get("special_requests"):
        summary_bits.append(
            "Special requests: " + ", ".join(payload["special_requests"]) + "."
        )
    summary_bits.append(
        f"Status: {payload.get('status', 'reported').replace('_', ' ')}. "
        "Block-level location only; no patient details. "
        "Unofficial — human-posted scanner report from the Fire Wire "
        "group; information may be incomplete. Call 911 for emergencies."
    )
    return {
        "rule_id": "firewire_group",
        "severity": payload.get("severity") or "moderate",
        "incident_key": f"firewire-{payload.get('id')}",
        "title": f"{label} — {town}",
        "summary": " ".join(summary_bits),
        "items": [],
        "source_ids": [SOURCE_KIND],
        "urls": [payload["source"]["post_url"]] if payload["source"].get("post_url") else [],
    }


def sync_alerts(now_s: int | None = None) -> dict[str, int]:
    """Record every feed incident into news_alerts (idempotent —
    record_alert updates on repeat sightings). Returns counts."""
    from app import news_ingest  # local import: avoids a cycle

    counts = {"new": 0, "updated": 0, "skipped": 0}
    for payload in incidents(limit=200):
        if not payload.get("id"):
            counts["skipped"] += 1
            continue
        result = news_ingest.record_alert(incident_to_alert(payload), now_s=now_s)
        if result == "new":
            counts["new"] += 1
        elif result == "updated":
            counts["updated"] += 1
        else:
            counts["skipped"] += 1
    return counts


async def _background_sync() -> None:
    """Sidecar loop: fold new feed incidents into news_alerts every
    5 minutes. Inert (and quiet) when no feed file exists."""
    import asyncio
    import logging

    log = logging.getLogger("sidecar.firewire")
    while True:
        try:
            if _FEED_FILE.exists():
                counts = await asyncio.to_thread(sync_alerts)
                if counts["new"]:
                    log.info("firewire group: %s new alert(s) recorded", counts["new"])
        except Exception:  # noqa: BLE001 — a bad feed must never kill the loop
            log.exception("firewire group sync failed")
        await asyncio.sleep(300)


def feed_age_s() -> float | None:
    try:
        return time.time() - _FEED_FILE.stat().st_mtime
    except OSError:
        return None
