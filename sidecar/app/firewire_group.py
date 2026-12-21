"""firewire_group.py — Fire Wire group incident bridge for the sidecar.

The poller (tools/firewire_poller, running where William's linked
Facebook account lives) reads the Cape May County Fire Wire group
read-only, parses posts + comments with app/dispatch_parse.py, and
writes one feed file (schema 'firewire-group-feed/1'). This module is
the sidecar half of the bridge: it loads that feed, geocodes and
corroborates incidents, serves them as map-ready payloads, and records
them into news_alerts through the same anomaly shape
dispatch_parse.dispatch_to_anomaly() produced for share-sheet
dispatches — so Fire Wire incidents surface through the existing
/api/alerts plumbing with their source attribution and post URL
attached.

Source ruling (William, 2026-12-13): the Fire Wire group is a usable
source. Every record carries the attribution 'Fire Wire group —
human-posted scanner report', the post author and the post URL.
These are residents' reports of public radio traffic, not an
official CAD feed, and the payloads say so.

Guardrails carried from the Fire Wire spec: the public location is
block-level (the as-reported address stays in location_reported for
the internal record; map payloads, geocode queries, and alert text use
the rounded form), no patient details ever appear (the parser extracts
none), and media is link-only — resident video is never copied;
publishable media arrives through the resident submission door (/submit).

Env:
  FIREWIRE_GROUP_FEED_FILE      feed path (default:
                                sidecar/data/firewire_group_feed.json)
  FIREWIRE_GEOCODE_CACHE_FILE   persistent geocode cache JSON (default:
                                sidecar/data/firewire_geocode_cache.json)
  FIREWIRE_UNMAPPED_ALERT_FILE  dedupe state JSON for unmapped incidents
                                (default: sidecar/data/firewire_unmapped_alerts.json)
  TOMTOM_API_KEY                optional backup geocoder key (unused when unset)
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import threading
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

log = logging.getLogger("sidecar.firewire")

FEED_SCHEMA = "firewire-group-feed/1"
SOURCE_KIND = "firewire_group"
SOURCE_LABEL = "Fire Wire group — human-posted scanner report"
GROUP_NAME = "Cape May County Fire Wire"

STALE_AGE_S = 900.0
VERIFY_WINDOW_S = 45 * 60
GEOCODE_MIN_INTERVAL_S = 1.1

# Cape May County (+ Corbin City) bounding box:
# Nominatim viewbox order is left,top,right,bottom (west,north,east,south).
CAPE_VIEWBOX = "-75.10,39.40,-74.45,38.85"
CAPE_TOMTOM_TOP_LEFT = "39.40,-75.10"
CAPE_TOMTOM_BTM_RIGHT = "38.85,-74.45"
USER_AGENT = "CapeMayDispatch/1.0 (+https://capemaydispatch.com)"

_DATA_DIR = Path(__file__).resolve().parents[1] / "data"

_FEED_FILE = Path(
    os.environ.get(
        "FIREWIRE_GROUP_FEED_FILE",
        str(_DATA_DIR / "firewire_group_feed.json"),
    )
)

_INIT_GEOCODE_CACHE_FILE = Path(
    os.environ.get(
        "FIREWIRE_GEOCODE_CACHE_FILE",
        str(_DATA_DIR / "firewire_geocode_cache.json"),
    )
)
_GEOCODE_CACHE_FILE: Path = _INIT_GEOCODE_CACHE_FILE

_INIT_UNMAPPED_ALERT_FILE = Path(
    os.environ.get(
        "FIREWIRE_UNMAPPED_ALERT_FILE",
        str(_DATA_DIR / "firewire_unmapped_alerts.json"),
    )
)
_UNMAPPED_ALERT_FILE: Path = _INIT_UNMAPPED_ALERT_FILE

# Per-incident verified coordinates: takes precedence over automated geocoding.
# Value shape: (lat, lon, precision).
LOCATION_OVERRIDES: dict[str, tuple[float, float, str]] = {
    "fw-4685805471666380": (39.21495, -74.69601, "intersection"),
}

# Municipality & unincorporated place centroids across Cape May County
# (plus mutual-aid neighbor Corbin City). The original 10 entries match
# the centres of the viewBounds rectangles in src/cityPois.js and are
# kept unchanged.
TOWN_CENTROIDS: dict[str, tuple[float, float]] = {
    # Original 10 towns (unchanged)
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
    # Production hotfix towns (exact values from live hotfix)
    "Seaville": (39.2085, -74.7043),
    "Erma": (39.0200, -74.8800),
    "Corbin City": (39.2850, -74.7400),
    "West Cape May": (38.9400, -74.9350),
    # Additional Cape May County places & boroughs/townships
    "Goshen": (39.1398, -74.8477),
    "Dias Creek": (39.0823, -74.8891),
    "Belleplain": (39.2615, -74.8699),
    "Tuckahoe": (39.2932, -74.7568),
    "Petersburg": (39.2579, -74.7282),
    "Woodbine": (39.2426, -74.8152),
    "Dennisville": (39.1965, -74.8243),
    "South Dennis": (39.1765, -74.8235),
    "Eldora": (39.2226, -74.9127),
    "Del Haven": (39.0432, -74.9110),
    "Miami Beach": (39.0209, -74.9235),
    "Rio Grande": (39.0148, -74.8818),
    "Green Creek": (39.0462, -74.8927),
    "Burleigh": (39.0548, -74.8535),
    "Mayville": (39.0643, -74.8360),
    "Swainton": (39.1243, -74.7927),
    "Clermont": (39.1526, -74.7699),
    "Ocean View": (39.1798, -74.7327),
    "Marmora": (39.2726, -74.6510),
    "Palermo": (39.2487, -74.6660),
    "Beesleys Point": (39.2865, -74.6368),
    "Strathmere": (39.1990, -74.6593),
    "Whitesboro": (39.0429, -74.8674),
    "Reed Beach": (39.1157, -74.8938),
    "Pierce Point": (39.0804, -74.9091),
    "Fishing Creek": (39.0265, -74.9377),
    "North Cape May": (38.9729, -74.9502),
    "Town Bank": (38.9854, -74.9482),
    "Cold Spring": (38.9693, -74.9143),
    "Schellenger Landing": (38.9476, -74.9052),
    "South Seaville": (39.1890, -74.7365),
    "Cape May Point": (38.9351, -74.9627),
    "West Wildwood": (39.0018, -74.8216),
    "Upper Township": (39.2570, -74.6920),
    "Middle Township": (39.0850, -74.8300),
    "Lower Township": (38.9830, -74.9180),
    "Dennis Township": (39.1970, -74.8240),
}

# Call-type keyword map for cross-source verification (word-boundary matched).
CALL_TYPE_KEYWORDS: dict[str, tuple[str, ...]] = {
    "structure_fire": (
        "structure fire",
        "house fire",
        "building fire",
        "condo fire",
        "commercial fire",
        "working fire",
        "fire",
        "blaze",
        "flames",
        "smoke",
        "alarm",
    ),
    "fire": (
        "fire",
        "brush fire",
        "wildfire",
        "vehicle fire",
        "car fire",
        "blaze",
        "flames",
        "smoke",
        "burning",
    ),
    "mvc": (
        "mvc",
        "mva",
        "crash",
        "accident",
        "collision",
        "wreck",
        "rollover",
        "overturned",
        "vehicle",
        "traffic",
        "road closed",
        "road blocked",
        "lane closed",
        "entrapment",
    ),
    "motorcycle_crash": (
        "motorcycle",
        "crash",
        "accident",
        "collision",
        "mvc",
        "mva",
        "wreck",
    ),
    "ems": (
        "ems",
        "medical",
        "ambulance",
        "medevac",
        "helicopter",
        "helo",
        "rescue",
        "injured",
        "injury",
        "cardiac",
        "overdose",
    ),
    "hazmat": (
        "hazmat",
        "gas leak",
        "odor of gas",
        "chemical",
        "spill",
        "fuel",
        "leak",
    ),
}

_SELF_SOURCES: frozenset[str] = frozenset({SOURCE_KIND, "firewire_unmapped"})
_BLOCK_OF_RE = re.compile(r"^(\d+)\s+block\s+of\s+(.+)$", re.I)
_LEADING_NUM_RE = re.compile(r"^(\d+)\s+(.+)$")
_BARE_ORDINAL_RE = re.compile(r"^\d+(?:st|nd|rd|th)$", re.I)

_cache: dict[str, Any] = {"mtime": None, "feed": None}
_geocode_lock = threading.Lock()
_last_geocode_ts: float = 0.0
_unmapped_lock = threading.Lock()


def feed_path() -> Path:
    return _FEED_FILE


def geocode_cache_path() -> Path:
    if _GEOCODE_CACHE_FILE != _INIT_GEOCODE_CACHE_FILE:
        return _GEOCODE_CACHE_FILE
    env_val = os.environ.get("FIREWIRE_GEOCODE_CACHE_FILE")
    return Path(env_val) if env_val else _GEOCODE_CACHE_FILE


def unmapped_alert_path() -> Path:
    if _UNMAPPED_ALERT_FILE != _INIT_UNMAPPED_ALERT_FILE:
        return _UNMAPPED_ALERT_FILE
    env_val = os.environ.get("FIREWIRE_UNMAPPED_ALERT_FILE")
    return Path(env_val) if env_val else _UNMAPPED_ALERT_FILE


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
    tmp.replace(path)


def _normalize_street(street: str) -> str:
    street = re.sub(r"\s+", " ", (street or "").strip())
    if _BARE_ORDINAL_RE.fullmatch(street):
        return f"{street} Street"
    return street


def block_level(location: str) -> str:
    """Round an as-reported location to block level for public use:
    '316 83rd' -> '300 block of 83rd Street'. Locations without a
    leading house number pass through unchanged."""
    loc = (location or "").strip()
    if "block of" in loc.lower():
        return loc  # already block-level as written
    m = _LEADING_NUM_RE.match(loc)
    if not m:
        return loc
    number, street = int(m.group(1)), m.group(2).strip()
    if number < 100:
        return street
    street = _normalize_street(street)
    return f"{number // 100 * 100} block of {street}"


def _valid_coords(coords: Any) -> tuple[float, float] | None:
    if not isinstance(coords, (tuple, list)) or len(coords) < 2:
        return None
    try:
        lat, lon = float(coords[0]), float(coords[1])
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)):
        return None
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return None
    return (lat, lon)


def _rate_limit_geocode() -> None:
    """Ensure at least GEOCODE_MIN_INTERVAL_S between real network geocode calls."""
    global _last_geocode_ts
    with _geocode_lock:
        now = time.monotonic()
        wait = GEOCODE_MIN_INTERVAL_S - (now - _last_geocode_ts)
        if _last_geocode_ts > 0.0 and wait > 0.0:
            time.sleep(wait)
        _last_geocode_ts = time.monotonic()


def _nominatim_search(query: str) -> tuple[float, float] | None:
    import httpx  # lazy: module boots without httpx installed

    _rate_limit_geocode()
    params = {
        "q": query,
        "format": "jsonv2",
        "limit": "1",
        "countrycodes": "us",
        "viewbox": CAPE_VIEWBOX,
        "bounded": "1",
    }
    resp = httpx.get(
        "https://nominatim.openstreetmap.org/search",
        params=params,
        headers={"User-Agent": USER_AGENT},
        timeout=5.0,
    )
    resp.raise_for_status()
    data = resp.json()
    if isinstance(data, list) and data:
        return _valid_coords((data[0].get("lat"), data[0].get("lon")))
    return None


def _tomtom_search(query: str, api_key: str) -> tuple[float, float] | None:
    import httpx  # lazy: module boots without httpx installed

    _rate_limit_geocode()
    encoded = urllib.parse.quote(query, safe="")
    url = f"https://api.tomtom.com/search/2/geocode/{encoded}.json"
    params = {
        "key": api_key,
        "limit": "1",
        "countrySet": "US",
        "topLeft": CAPE_TOMTOM_TOP_LEFT,
        "btmRight": CAPE_TOMTOM_BTM_RIGHT,
    }
    resp = httpx.get(
        url,
        params=params,
        headers={"User-Agent": USER_AGENT},
        timeout=5.0,
    )
    resp.raise_for_status()
    data = resp.json()
    results = data.get("results") if isinstance(data, dict) else None
    if isinstance(results, list) and results:
        pos = results[0].get("position") or {}
        return _valid_coords((pos.get("lat"), pos.get("lon")))
    return None


def geocode(query: str) -> tuple[float, float] | None:
    """Default injectable geocoder: Nominatim bounded to Cape May County,
    with TomTom Search as backup only when env TOMTOM_API_KEY is set.

    Returns (lat, lon) or None for a clean no-match. Raises on network /
    provider errors so the cache wrapper falls back without poisoning
    negative-result caching.
    """
    q = (query or "").strip()
    if not q:
        return None
    try:
        import httpx  # noqa: F401 — check lazy availability
    except ImportError:
        log.warning("firewire geocode skipped: httpx not installed")
        return None

    tomtom_key = (os.environ.get("TOMTOM_API_KEY") or "").strip()
    nom_exc: Exception | None = None
    try:
        hit = _nominatim_search(q)
        if hit is not None:
            return hit
    except Exception as exc:  # noqa: BLE001
        nom_exc = exc
        if not tomtom_key:
            raise
        log.warning("firewire nominatim geocode failed for %r: %s", q, exc)

    if tomtom_key:
        hit = _tomtom_search(q, tomtom_key)
        if hit is not None:
            return hit
        if nom_exc is not None:
            return None
    return None


def _load_geocode_cache(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def _cached_geocode(
    query: str,
    geocoder: Callable[[str], tuple[float, float] | None] | None = None,
) -> tuple[float, float] | None:
    """Look up query in the persistent JSON cache; call geocoder on miss.

    Both positive hits and clean negative results (None) are cached so a
    query is never fetched twice. Exceptions from the geocoder are logged
    and return None without writing a negative cache entry.
    """
    q = (query or "").strip()
    if not q:
        return None
    key = q.lower()
    cache_file = geocode_cache_path()
    with _geocode_lock:
        cache = _load_geocode_cache(cache_file)
        if key in cache:
            entry = cache[key]
            if entry is None:
                return None
            if isinstance(entry, dict):
                return _valid_coords((entry.get("lat"), entry.get("lon")))
            return _valid_coords(entry)

    fn = geocoder if geocoder is not None else geocode
    try:
        result = fn(q)
    except Exception as exc:  # noqa: BLE001
        log.warning("firewire geocode failed for %r: %s", q, exc)
        return None

    coords = _valid_coords(result) if result is not None else None
    stored: Any = {"lat": coords[0], "lon": coords[1]} if coords is not None else None
    with _geocode_lock:
        cache = _load_geocode_cache(cache_file)
        cache[key] = stored
        try:
            _atomic_write_json(cache_file, cache)
        except OSError as exc:
            log.warning("firewire geocode cache write failed: %s", exc)
    return coords


def _lookup_override(incident_key: str) -> tuple[float, float, str] | None:
    if not incident_key or incident_key not in LOCATION_OVERRIDES:
        return None
    entry = LOCATION_OVERRIDES[incident_key]
    if isinstance(entry, dict):
        coords = _valid_coords((entry.get("lat"), entry.get("lon")))
        prec = str(entry.get("precision") or "intersection")
        return (coords[0], coords[1], prec) if coords else None
    if isinstance(entry, (tuple, list)) and len(entry) >= 2:
        coords = _valid_coords((entry[0], entry[1]))
        prec = str(entry[2]) if len(entry) >= 3 and entry[2] else "intersection"
        return (coords[0], coords[1], prec) if coords else None
    return None


def _lookup_town_centroid(town: str) -> tuple[float, float] | None:
    name = (town or "").strip()
    if not name:
        return None
    if name in TOWN_CENTROIDS:
        return TOWN_CENTROIDS[name]
    low = name.lower()
    for key, coords in TOWN_CENTROIDS.items():
        if key.lower() == low:
            return coords
    return None


def _intersection_query(location_reported: str, town: str) -> str | None:
    loc = (location_reported or "").strip()
    if "/" not in loc:
        return None
    parts = [re.sub(r"\s+", " ", p.strip()) for p in loc.split("/") if p.strip()]
    if len(parts) < 2:
        return None
    area = f"{town}, NJ" if town else "Cape May County, NJ"
    return f"{parts[0]} & {parts[1]}, {area}"


def _block_query(location_reported: str, town: str) -> str | None:
    loc = (location_reported or "").strip()
    if not loc or "/" in loc:
        return None
    m_block = _BLOCK_OF_RE.match(loc)
    if m_block:
        number = int(m_block.group(1))
        street = _normalize_street(m_block.group(2))
        area = f"{town}, NJ" if town else "Cape May County, NJ"
        return f"{number} {street}, {area}"
    m_num = _LEADING_NUM_RE.match(loc)
    if not m_num:
        return None
    number = int(m_num.group(1))
    street = _normalize_street(m_num.group(2))
    area = f"{town}, NJ" if town else "Cape May County, NJ"
    if number >= 100:
        block_num = number // 100 * 100
        return f"{block_num} {street}, {area}"
    return f"{street}, {area}"


def _resolve_location(
    incident: dict[str, Any],
    *,
    geocoder: Callable[[str], tuple[float, float] | None] | None = None,
) -> tuple[float | None, float | None, str]:
    """Resolve (lat, lon, geocode_precision) using the staged hierarchy:
      (a) LOCATION_OVERRIDES by incident_key
      (b) intersection parse of location_reported -> geocoder -> 'intersection'
      (c) address/block parse of location_reported -> geocoder -> 'block'
      (d) municipality/place centroid table -> 'municipality'
      (e) unmapped -> (None, None, 'none')
    """
    incident_key = str(incident.get("incident_key") or "").strip()
    town = str(incident.get("municipality") or "").strip()
    loc_reported = str(incident.get("location_reported") or "").strip()

    # (a) Manual/verified override by incident_key
    override = _lookup_override(incident_key)
    if override is not None:
        return override

    # (b) Intersection parse ("Rt 9/St Katherine")
    inter_q = _intersection_query(loc_reported, town)
    if inter_q is not None:
        coords = _cached_geocode(inter_q, geocoder=geocoder)
        if coords is not None:
            return (coords[0], coords[1], "intersection")

    # (c) Address / block parse ("316 83rd" or "300 block of 83rd Street")
    block_q = _block_query(loc_reported, town)
    if block_q is not None:
        coords = _cached_geocode(block_q, geocoder=geocoder)
        if coords is not None:
            return (coords[0], coords[1], "block")

    # (d) Municipality / unincorporated place centroid table
    centroid = _lookup_town_centroid(town)
    if centroid is not None:
        return (centroid[0], centroid[1], "municipality")

    # (e) Unmapped
    return (None, None, "none")


def _parse_timestamp_s(value: Any) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        val = float(value)
        if not math.isfinite(val):
            return None
        return val / 1000.0 if val >= 1e12 else val
    if isinstance(value, str):
        raw = value.strip()
        if not raw:
            return None
        try:
            num = float(raw)
            if math.isfinite(num):
                return num / 1000.0 if num >= 1e12 else num
        except ValueError:
            pass
        iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        try:
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            return None
    return None


def _keywords_for_incident(incident: dict[str, Any]) -> tuple[str, ...]:
    call_type = str(incident.get("call_type") or "").strip().lower()
    if call_type in CALL_TYPE_KEYWORDS:
        return CALL_TYPE_KEYWORDS[call_type]
    label = str(incident.get("call_type_label") or "").strip().lower()
    words = [w for w in re.findall(r"[a-z]{4,}", label) if w not in ("incident", "report")]
    return tuple(dict.fromkeys(words))


def _town_matches(inc_town: str, cand_town: str, cand_text: str) -> bool:
    inc_low = inc_town.strip().lower()
    if not inc_low:
        return False
    cand_low = cand_town.strip().lower()
    if cand_low and cand_low == inc_low:
        return True
    # Avoid shorter town names matching inside longer Cape May place names
    # (e.g. "Cape May" matching "Cape May Court House" or "Wildwood" matching "Wildwood Crest").
    scrubbed = cand_text.lower()
    for other in TOWN_CENTROIDS:
        other_low = other.lower()
        if other_low != inc_low and inc_low in other_low:
            scrubbed = re.sub(rf"\b{re.escape(other_low)}\b", " ", scrubbed)
    return bool(re.search(rf"\b{re.escape(inc_low)}\b", scrubbed))


def verify_incident(
    incident: dict[str, Any],
    candidates: list[dict[str, Any]] | None,
) -> dict[str, Any]:
    """Cross-check one Fire Wire incident against candidate items/alerts.

    Pure function — never raises, never calls the network.
    Match rule:
      - candidate time within +-45 minutes of first_reported_at
      - AND (same municipality OR town name in candidate text)
      - AND call-type keyword overlap
    """
    default: dict[str, Any] = {"status": "single_source", "sources": []}
    try:
        if not incident or not candidates:
            return default
        inc_ts = _parse_timestamp_s(incident.get("first_reported_at"))
        inc_town = str(incident.get("municipality") or "").strip()
        keywords = _keywords_for_incident(incident)
        if inc_ts is None or not inc_town or not keywords:
            return default

        matched_sources: list[str] = []
        seen_sources: set[str] = set()
        for cand in candidates:
            if not isinstance(cand, dict):
                continue
            rule_id = str(cand.get("rule_id") or "").strip().lower()
            if rule_id in _SELF_SOURCES:
                continue
            source = str(
                cand.get("source")
                or cand.get("source_name")
                or cand.get("source_id")
                or ""
            ).strip()
            if not source or source.lower() in _SELF_SOURCES:
                continue

            cand_ts = None
            for field in ("at", "time", "timestamp", "published_at", "first_seen", "last_seen", "pub_ms"):
                cand_ts = _parse_timestamp_s(cand.get(field))
                if cand_ts is not None:
                    break
            if cand_ts is None or abs(cand_ts - inc_ts) > VERIFY_WINDOW_S:
                continue

            cand_town = str(cand.get("town") or cand.get("municipality") or "").strip()
            cand_text = " ".join(
                str(cand.get(k) or "")
                for k in ("title", "text", "summary", "location", "town", "municipality")
            ).strip()
            if not _town_matches(inc_town, cand_town, cand_text):
                continue

            low_text = cand_text.lower()
            if not any(re.search(rf"\b{re.escape(kw)}\b", low_text) for kw in keywords):
                continue

            if source not in seen_sources:
                seen_sources.add(source)
                matched_sources.append(source)

        if matched_sources:
            return {"status": "corroborated", "sources": matched_sources}
        return default
    except Exception:  # noqa: BLE001 — verification must never block or break pins
        return default


def _collect_candidates() -> list[dict[str, Any]]:
    """Read corroboration candidates already stored by the sidecar without
    any network calls. Uses lazy news_ingest import to avoid import cycles;
    reads both news_alerts (latest_alerts) and news_items (latest) from the
    sidecar SQLite DB and degrades to [] on any error.
    """
    candidates: list[dict[str, Any]] = []
    try:
        from app import news_ingest  # local import: avoids circular import

        for row in news_ingest.latest_alerts(limit=100):
            rule_id = str(row.get("rule_id") or "")
            if rule_id in _SELF_SOURCES:
                continue
            row_sources = [
                str(s) for s in (row.get("sources") or []) if str(s) not in _SELF_SOURCES
            ]
            source_name = ", ".join(row_sources) if row_sources else rule_id or "news_alerts"
            candidates.append(
                {
                    "source": source_name,
                    "rule_id": rule_id,
                    "title": row.get("title") or "",
                    "text": f"{row.get('title') or ''} {row.get('summary') or ''}".strip(),
                    "at": row.get("first_seen") or row.get("last_seen") or row.get("alerted_at"),
                }
            )

        for item in news_ingest.latest(limit=100):
            src = str(item.get("source_name") or item.get("source_id") or "").strip()
            if not src or src.lower() in _SELF_SOURCES:
                continue
            candidates.append(
                {
                    "source": src,
                    "title": item.get("title") or "",
                    "text": f"{item.get('title') or ''} {item.get('summary') or ''}".strip(),
                    "at": item.get("pub_ms") or item.get("published"),
                }
            )
    except Exception as exc:  # noqa: BLE001
        log.debug("firewire verification candidate lookup skipped: %s", exc)
        return []
    return candidates


def _load_unmapped_state(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(raw.get("alerted"), dict):
            return raw
    except (OSError, ValueError):
        pass
    return {"alerted": {}}


def _record_unmapped_alert(payload: dict[str, Any]) -> dict[str, Any] | None:
    """Emit exactly one alert per unmapped incident_key (geocode_precision == 'none').

    Dedupe state is persisted in FIREWIRE_UNMAPPED_ALERT_FILE. Appends a
    warning log line and records the alert via news_ingest.record_alert if
    cleanly importable. Never sends to Slack; never raises.
    """
    incident_key = str(payload.get("id") or "").strip()
    if not incident_key:
        return None
    state_path = unmapped_alert_path()
    with _unmapped_lock:
        state = _load_unmapped_state(state_path)
        if incident_key in state["alerted"]:
            return None

        title_part = payload.get("title") or payload.get("call_type_label") or "Incident"
        loc_part = (
            payload.get("location_public")
            or payload.get("municipality")
            or "unknown location"
        )
        post_url = (payload.get("source") or {}).get("post_url")
        alert: dict[str, Any] = {
            "rule_id": "firewire_unmapped",
            "severity": "low",
            "incident_key": incident_key,
            "title": f"Unmapped incident: {title_part} — {loc_part}",
            "summary": (
                f"Fire Wire incident {incident_key} resolved to geocode_precision='none' "
                f"(municipality={payload.get('municipality') or 'unknown'}, "
                f"location_public={loc_part})."
            ),
            "items": [],
            "source_ids": [SOURCE_KIND],
            "urls": [post_url] if post_url else [],
        }
        state["alerted"][incident_key] = alert
        try:
            _atomic_write_json(state_path, state)
        except OSError as exc:
            log.warning("firewire unmapped alert state write failed: %s", exc)

    log.warning("firewire_unmapped [%s]: %s", incident_key, alert["title"])
    try:
        from app import news_ingest  # local import: avoids circular import

        news_ingest.record_alert(alert)
    except Exception as exc:  # noqa: BLE001
        log.debug("firewire_unmapped news_ingest.record_alert skipped: %s", exc)
    return alert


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


def _payload(
    incident: dict[str, Any],
    *,
    geocoder: Callable[[str], tuple[float, float] | None] | None = None,
    candidates: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """One feed incident -> the map-ready payload the API serves."""
    town = incident.get("municipality") or ""
    lat, lon, precision = _resolve_location(incident, geocoder=geocoder)
    cand_list = _collect_candidates() if candidates is None else candidates
    verification = verify_incident(incident, cand_list)
    payload = {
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
        "geocode_precision": precision,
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
        "verification": verification,
        "source": {
            "kind": SOURCE_KIND,
            "label": SOURCE_LABEL,
            "group": GROUP_NAME,
            "post_url": incident.get("source_post_url"),
            "author": incident.get("source_author"),
            "media": incident.get("media", []),
        },
    }
    if precision == "none":
        _record_unmapped_alert(payload)
    return payload


def incidents(
    limit: int = 50,
    *,
    geocoder: Callable[[str], tuple[float, float] | None] | None = None,
    candidates: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    feed = load_feed()
    if not feed:
        return []
    cand_list = _collect_candidates() if candidates is None else candidates
    rows = [
        _payload(i, geocoder=geocoder, candidates=cand_list)
        for i in feed.get("incidents", [])
    ]
    rows.sort(key=lambda r: r.get("updated_at") or "", reverse=True)
    return rows[:limit]


def status() -> dict[str, Any]:
    feed = load_feed()
    age = feed_age_s()
    age_rounded = round(max(0.0, age), 1) if age is not None else None
    stale = bool(age is not None and age > STALE_AGE_S)
    if not feed:
        return {
            "ok": False,
            "source": SOURCE_KIND,
            "feed_file": str(_FEED_FILE),
            "feed_present": False,
            "feed_age_s": age_rounded,
            "stale": stale,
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
        "feed_age_s": age_rounded,
        "stale": stale,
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
