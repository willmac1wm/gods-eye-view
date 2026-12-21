"""Fire Wire group bridge (app/dispatch_parse.py extensions +
app/firewire_group.py). No network, no Facebook.

Compatible with both pytest and sidecar/run_tests.py (which injects only
monkeypatch and tmp_path by parameter name).

The worked example is the 2026-12-13 Stone Harbor second-alarm
condo fire exactly as posted to the group: the dispatch post and the
comment updates that carried its escalation.
"""
import contextlib
import json
import logging
import os
import sys
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import dispatch_parse as dp
from app import firewire_group as fw
from app import news_ingest

_REAL_GEOCODE = fw.geocode
_REAL_COLLECT_CANDIDATES = fw._collect_candidates


def _isolate(monkeypatch, tmp_path):
    """Keep tests 100% network-free and isolated from repo data/ under both
    pytest and sidecar/run_tests.py."""
    monkeypatch.setattr(fw, "_GEOCODE_CACHE_FILE", tmp_path / "geocode_cache.json")
    monkeypatch.setattr(fw, "_UNMAPPED_ALERT_FILE", tmp_path / "unmapped_alerts.json")
    monkeypatch.setattr(fw, "geocode", lambda _q: None)
    monkeypatch.setattr(fw, "_collect_candidates", lambda: [])
    monkeypatch.setattr(news_ingest, "DB_PATH", tmp_path / "news.db")
    monkeypatch.setenv("FIREWIRE_GEOCODE_CACHE_FILE", "")
    monkeypatch.setenv("FIREWIRE_UNMAPPED_ALERT_FILE", "")
    monkeypatch.setenv("TOMTOM_API_KEY", "")


@contextlib.contextmanager
def _capture_logs(logger_name: str, level: int = logging.WARNING):
    """Stdlib log capture (works under both pytest and run_tests.py)."""
    records: list[logging.LogRecord] = []

    class _ListHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    logger = logging.getLogger(logger_name)
    handler = _ListHandler(level=level)
    old_level = logger.level
    if old_level == logging.NOTSET or old_level > level:
        logger.setLevel(level)
    logger.addHandler(handler)
    try:
        yield records
    finally:
        logger.removeHandler(handler)
        logger.setLevel(old_level)


POST = "ST 13 11 70 ? STONE HARBOR 316 83rd..commercial structure\n*2nd alarm"

COMMENTS = [
    "Heavy fire, middle of condo unit",
    "2nd alarm",
    "73",
    "Requesting 61s fireboat",
    "Requesting fireboat2",
    "ST 72",
    "14-1 rehab",
    "Bulk knocked",
    "They need Squad 3 from wildwood",
    "ST 74",
    "Under control, will be on scene for quite a while",
    "Prayers for everyone's safety",
]


def test_stone_harbor_post_parses():
    p = dp.parse_dispatch(POST)
    assert p is not None
    assert [u["number"] for u in p["units"]] == ["13", "11", "70"]
    assert p["town"] == "Stone Harbor"
    assert p["location"] == "316 83rd"
    assert p["call_type"] == "structure_fire"
    assert p["alarm_level"] == 2


def test_major_classification_is_distance_independent():
    p = dp.parse_dispatch(POST)
    assert p["major"] is True
    assert p["tier"] == "county_top"
    assert "structure_fire" in p["reasons"]
    assert "multi_alarm" in p["reasons"]
    routine = dp.parse_dispatch("Sq3 West WW 745 W Poplar..MVC")
    assert routine["major"] is False
    assert routine["tier"] == "standard"


def test_full_town_names_do_not_shadow_abbreviations():
    p = dp.parse_dispatch("ST 51 CM Rosemans/Lafayette..MVC")
    assert p["town"] == "Cape May"
    p = dp.parse_dispatch("Sq3 West WW 745 W Poplar..MVC")
    assert p["town"] == "West Wildwood"
    p = dp.parse_dispatch("ST 20 AVALON 200 21st..structure")
    assert p["town"] == "Avalon"


def test_comment_updates_carry_the_escalation():
    signals = {}
    for text in COMMENTS:
        upd = dp.parse_update(text)
        if upd is None:
            signals[text] = None
            continue
        signals[text] = [s["signal"] for s in upd["signals"]]
    assert signals["Prayers for everyone's safety"] is None
    assert "alarm" in signals["2nd alarm"]
    assert "special_request" in signals["Requesting 61s fireboat"]
    assert "additional_units" in signals["ST 74"]
    assert "additional_units" in signals["73"]
    assert "condition" in signals["Heavy fire, middle of condo unit"]
    assert "condition" in signals["Bulk knocked"]
    assert "unit_request" in signals["They need Squad 3 from wildwood"]
    assert "under_control" in signals[
        "Under control, will be on scene for quite a while"
    ]


def test_fireboat_unit_numbers():
    assert dp._special_requests("Requesting 61s fireboat") == ["fireboat_61"]
    assert dp._special_requests("Requesting fireboat2") == ["fireboat_2"]
    assert dp._special_requests("ST 13 responding") == []


def test_block_level_rounding():
    assert fw.block_level("316 83rd") == "300 block of 83rd Street"
    assert fw.block_level("146 Springers Mill") == "100 block of Springers Mill"
    assert fw.block_level("Rt 9/Crestview Dr") == "Rt 9/Crestview Dr"
    assert fw.block_level("4200 block of Pacific") == "4200 block of Pacific"


def _feed_incident():
    return {
        "incident_key": "fw-4677283412518586",
        "call_type": "structure_fire",
        "call_type_label": "Commercial structure fire",
        "title": "Commercial structure fire — Stone Harbor",
        "municipality": "Stone Harbor",
        "location_public": "300 block of 83rd Street",
        "location_reported": "316 83rd",
        "alarm_level": 2,
        "major": True,
        "tier": "county_top",
        "major_reasons": ["structure_fire", "multi_alarm"],
        "severity": "high",
        "units": [{"type": "station", "number": "13", "raw": "ST13"}],
        "special_requests": ["fireboat_61"],
        "status": "under_control",
        "status_progression": [],
        "first_reported_at": "2026-12-13T20:19:12+00:00",
        "updated_at": "2026-12-13T21:24:32+00:00",
        "source_post_url": "https://facebook.com/groups/1581129035467388/permalink/4677283412518586/",
        "source_author": "Teresa Johnson",
        "media": [],
    }


def test_feed_round_trip_and_payload(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    feed = {
        "schema": "firewire-group-feed/1",
        "generated_at": "2026-12-13T22:00:00+00:00",
        "incidents": [_feed_incident()],
    }
    path = tmp_path / "feed.json"
    path.write_text(json.dumps(feed), encoding="utf-8")
    monkeypatch.setattr(fw, "_FEED_FILE", path)
    fw._cache.update(mtime=None, feed=None)
    rows = fw.incidents()
    assert len(rows) == 1
    row = rows[0]
    assert row["municipality"] == "Stone Harbor"
    assert row["lat"] == 39.05 and row["lon"] == -74.76
    assert row["geocode_precision"] == "municipality"
    assert row["major"] is True and row["tier"] == "county_top"
    assert row["source"]["label"].startswith("Fire Wire group")
    assert row["source"]["author"] == "Teresa Johnson"
    st = fw.status()
    assert st["ok"] is True and st["incidents"] == 1 and st["major"] == 1


def test_alert_shape_uses_block_level_only(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    feed_payload = fw._payload(_feed_incident())
    alert = fw.incident_to_alert(feed_payload)
    assert alert["rule_id"] == "firewire_group"
    assert alert["incident_key"] == "firewire-fw-4677283412518586"
    assert "300 block of 83rd Street" in alert["summary"]
    assert "316" not in alert["summary"]
    assert alert["urls"] == [
        "https://facebook.com/groups/1581129035467388/permalink/4677283412518586/"
    ]


def test_missing_feed_is_honest(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    monkeypatch.setattr(fw, "_FEED_FILE", tmp_path / "nope.json")
    fw._cache.update(mtime=None, feed=None)
    assert fw.incidents() == []
    st = fw.status()
    assert st["ok"] is False and st["feed_present"] is False
    assert st["feed_age_s"] is None and st["stale"] is False


# --- Stage 2: Geocoding (hotfix + expanded places + intersection/block + cache) ---


def _assert_hotfix_town(town, expected_lat, expected_lon, tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    inc = {
        **_feed_incident(),
        "incident_key": f"fw-hotfix-{town.lower().replace(' ', '-')}",
        "municipality": town,
        "location_public": "Rt 9",
        "location_reported": "Rt 9",
    }
    payload = fw._payload(inc)
    assert fw.TOWN_CENTROIDS[town] == (expected_lat, expected_lon)
    assert payload["lat"] == expected_lat
    assert payload["lon"] == expected_lon
    assert payload["geocode_precision"] == "municipality"


def test_hotfix_town_seaville(tmp_path, monkeypatch):
    _assert_hotfix_town("Seaville", 39.2085, -74.7043, tmp_path, monkeypatch)


def test_hotfix_town_erma(tmp_path, monkeypatch):
    _assert_hotfix_town("Erma", 39.0200, -74.8800, tmp_path, monkeypatch)


def test_hotfix_town_corbin_city(tmp_path, monkeypatch):
    _assert_hotfix_town("Corbin City", 39.2850, -74.7400, tmp_path, monkeypatch)


def test_hotfix_town_west_cape_may(tmp_path, monkeypatch):
    _assert_hotfix_town("West Cape May", 38.9400, -74.9350, tmp_path, monkeypatch)


def test_location_override_hotfix_takes_precedence(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    called = []
    inc = {
        **_feed_incident(),
        "incident_key": "fw-4685805471666380",
        "municipality": "Seaville",
        "location_public": "Rt 9/St Katherine",
        "location_reported": "Rt 9/St Katherine",
    }
    payload = fw._payload(inc, geocoder=lambda q: called.append(q) or (39.0, -74.0))
    assert payload["lat"] == 39.21495
    assert payload["lon"] == -74.69601
    assert payload["geocode_precision"] == "intersection"
    assert called == []


def test_expanded_cape_may_places_present_and_bounded():
    required_places = [
        "Goshen",
        "Dias Creek",
        "Belleplain",
        "Tuckahoe",
        "Petersburg",
        "Woodbine",
        "Dennisville",
        "South Dennis",
        "Eldora",
        "Del Haven",
        "Miami Beach",
        "Rio Grande",
        "Green Creek",
        "Burleigh",
        "Mayville",
        "Swainton",
        "Clermont",
        "Ocean View",
        "Marmora",
        "Palermo",
        "Beesleys Point",
        "Strathmere",
        "Whitesboro",
        "Reed Beach",
        "Pierce Point",
        "Fishing Creek",
        "North Cape May",
        "Town Bank",
        "Cold Spring",
        "Schellenger Landing",
    ]
    for place in required_places:
        assert place in fw.TOWN_CENTROIDS, f"missing place: {place}"
        lat, lon = fw.TOWN_CENTROIDS[place]
        assert 38.85 <= lat <= 39.40
        assert -75.10 <= lon <= -74.45


def test_seaville_intersection_geocodes_with_fake_geocoder(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    seen = []

    def fake_geocode(query: str):
        seen.append(query)
        return (39.21495, -74.69601)

    inc = {
        **_feed_incident(),
        "incident_key": "fw-seaville-inter-test",
        "call_type": "mvc",
        "call_type_label": "Motor vehicle crash",
        "municipality": "Seaville",
        "location_public": "Rt 9/St Katherine",
        "location_reported": "Rt 9/St Katherine",
    }
    payload = fw._payload(inc, geocoder=fake_geocode)
    assert payload["lat"] == 39.21495
    assert payload["lon"] == -74.69601
    assert payload["geocode_precision"] == "intersection"
    assert len(seen) == 1
    assert "Rt 9" in seen[0] and "St Katherine" in seen[0] and "Seaville" in seen[0]


def test_block_address_geocodes_with_block_precision(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    seen = []

    def fake_geocode(query: str):
        seen.append(query)
        return (39.0481, -74.7612)

    inc = {
        **_feed_incident(),
        "incident_key": "fw-block-test",
        "municipality": "Stone Harbor",
        "location_public": "300 block of 83rd Street",
        "location_reported": "316 83rd",
    }
    payload = fw._payload(inc, geocoder=fake_geocode)
    assert payload["lat"] == 39.0481
    assert payload["lon"] == -74.7612
    assert payload["geocode_precision"] == "block"
    assert len(seen) == 1
    # Guardrail: geocode query uses the rounded block, never the exact house number
    assert "300 83rd Street" in seen[0]
    assert "316" not in seen[0]


def test_geocode_cache_hits_positive_and_negative(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    cache_path = tmp_path / "fw_cache.json"
    monkeypatch.setattr(fw, "_GEOCODE_CACHE_FILE", cache_path)
    calls: list[str] = []

    def fake_geocode(query: str):
        calls.append(query)
        if "St Katherine" in query:
            return (39.21495, -74.69601)
        return None

    hit_inc = {
        **_feed_incident(),
        "incident_key": "fw-cache-hit",
        "municipality": "Seaville",
        "location_public": "Rt 9/St Katherine",
        "location_reported": "Rt 9/St Katherine",
    }
    p1 = fw._payload(hit_inc, geocoder=fake_geocode)
    p2 = fw._payload(hit_inc, geocoder=fake_geocode)
    assert (p1["lat"], p1["lon"]) == (39.21495, -74.69601)
    assert (p2["lat"], p2["lon"]) == (39.21495, -74.69601)
    assert len(calls) == 1

    miss_inc = {
        **_feed_incident(),
        "incident_key": "fw-cache-miss",
        "municipality": "Seaville",
        "location_public": "Rt 9/Unknown Crossroad",
        "location_reported": "Rt 9/Unknown Crossroad",
    }
    m1 = fw._payload(miss_inc, geocoder=fake_geocode)
    m2 = fw._payload(miss_inc, geocoder=fake_geocode)
    assert m1["geocode_precision"] == "municipality"
    assert m2["geocode_precision"] == "municipality"
    assert (m1["lat"], m1["lon"]) == fw.TOWN_CENTROIDS["Seaville"]
    # Negative result was cached, so fake_geocode was called only once for the miss too
    assert len(calls) == 2

    disk = json.loads(cache_path.read_text(encoding="utf-8"))
    assert disk["rt 9 & st katherine, seaville, nj"] == {
        "lat": 39.21495,
        "lon": -74.69601,
    }
    assert disk["rt 9 & unknown crossroad, seaville, nj"] is None


def test_geocoder_exception_falls_back_to_municipality_and_logs(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)

    def boom(_query: str):
        raise RuntimeError("nominatim 503 outage")

    inc = {
        **_feed_incident(),
        "incident_key": "fw-outage-test",
        "municipality": "Erma",
        "location_public": "Rt 9/Breakwater Rd",
        "location_reported": "Rt 9/Breakwater Rd",
    }
    with _capture_logs("sidecar.firewire", logging.WARNING) as records:
        payload = fw._payload(inc, geocoder=boom)

    assert (payload["lat"], payload["lon"]) == fw.TOWN_CENTROIDS["Erma"]
    assert payload["geocode_precision"] == "municipality"
    assert any("firewire geocode failed" in r.getMessage() for r in records)
    # Outage must not poison the negative cache
    cache_path = fw.geocode_cache_path()
    assert not cache_path.exists() or (
        "rt 9 & breakwater rd, erma, nj"
        not in json.loads(cache_path.read_text(encoding="utf-8"))
    )


def test_default_geocode_nominatim_bounded_and_tomtom_backup(tmp_path, monkeypatch):
    """Exercise default geocode() with a mocked httpx module (no network)."""
    _isolate(monkeypatch, tmp_path)
    requests: list[tuple[str, dict]] = []

    class FakeResp:
        def __init__(self, body):
            self._body = body

        def raise_for_status(self):
            return None

        def json(self):
            return self._body

    def fake_get(url, params=None, headers=None, timeout=None):
        requests.append((url, dict(params or {})))
        if "nominatim.openstreetmap.org" in url:
            if "St Katherine" in (params or {}).get("q", ""):
                return FakeResp([{"lat": "39.21495", "lon": "-74.69601"}])
            return FakeResp([])
        if "api.tomtom.com" in url:
            return FakeResp({"results": [{"position": {"lat": 39.2151, "lon": -74.6958}}]})
        return FakeResp([])

    fake_httpx = types.SimpleNamespace(get=fake_get)
    monkeypatch.setitem(sys.modules, "httpx", fake_httpx)
    monkeypatch.setattr(fw, "_rate_limit_geocode", lambda: None)

    # 1. Nominatim hit (bounded to Cape May County viewbox)
    hit = _REAL_GEOCODE("Rt 9 & St Katherine, Seaville, NJ")
    assert hit == (39.21495, -74.69601)
    assert len(requests) == 1
    assert "nominatim.openstreetmap.org" in requests[0][0]
    assert requests[0][1]["bounded"] == "1"
    assert requests[0][1]["viewbox"] == fw.CAPE_VIEWBOX

    # 2. Nominatim miss with no TOMTOM_API_KEY -> no TomTom call, returns None
    requests.clear()
    assert _REAL_GEOCODE("Rt 9 & Shore Rd, Seaville, NJ") is None
    assert len(requests) == 1
    assert "nominatim.openstreetmap.org" in requests[0][0]

    # 3. Nominatim miss WITH TOMTOM_API_KEY -> TomTom backup is called
    requests.clear()
    monkeypatch.setenv("TOMTOM_API_KEY", "fake-key")
    tt_hit = _REAL_GEOCODE("Rt 9 & Shore Rd, Seaville, NJ")
    assert tt_hit == (39.2151, -74.6958)
    assert len(requests) == 2
    assert "nominatim.openstreetmap.org" in requests[0][0]
    assert "api.tomtom.com" in requests[1][0]
    assert requests[1][1]["key"] == "fake-key"


# --- Stage 3: Verification ---


def test_verify_incident_corroborated_and_single_source():
    inc = {
        **_feed_incident(),
        "incident_key": "fw-verify-1",
        "call_type": "mvc",
        "call_type_label": "Motor vehicle crash",
        "municipality": "Seaville",
        "first_reported_at": "2026-12-20T15:00:00+00:00",
    }

    # Within +-45 min, town in text, keyword overlap -> corroborated
    matching_candidates = [
        {
            "source": "511nj",
            "title": "Crash on Route 9 in Seaville — lane blocked",
            "at": "2026-12-20T15:18:00+00:00",
        },
        {
            "source": "nws",
            "title": "Coastal flood advisory for Cape May County",
            "at": "2026-12-20T15:05:00+00:00",
        },
    ]
    res = fw.verify_incident(inc, matching_candidates)
    assert res == {"status": "corroborated", "sources": ["511nj"]}

    # Out of +-45 min window -> single_source
    out_of_window = [
        {
            "source": "511nj",
            "title": "Crash on Route 9 in Seaville",
            "at": "2026-12-20T16:10:00+00:00",
        }
    ]
    assert fw.verify_incident(inc, out_of_window) == {
        "status": "single_source",
        "sources": [],
    }

    # Wrong town (including shorter town name inside longer place name) -> single_source
    wildwood_inc = {**inc, "municipality": "Wildwood"}
    crest_cand = [
        {
            "source": "511nj",
            "title": "Crash in Wildwood Crest on Pacific Ave",
            "at": "2026-12-20T15:10:00+00:00",
        }
    ]
    assert fw.verify_incident(wildwood_inc, crest_cand) == {
        "status": "single_source",
        "sources": [],
    }

    # Fire Wire must never self-corroborate
    self_cand = [
        {
            "source": "firewire_group",
            "title": "Crash in Seaville",
            "at": "2026-12-20T15:02:00+00:00",
        }
    ]
    assert fw.verify_incident(inc, self_cand) == {
        "status": "single_source",
        "sources": [],
    }


def test_payload_includes_verification_from_news_ingest_store(tmp_path, monkeypatch):
    """Default candidate collector reads news_ingest SQLite store with no network."""
    _isolate(monkeypatch, tmp_path)
    db_path = tmp_path / "news.db"
    monkeypatch.setattr(news_ingest, "DB_PATH", db_path)
    news_ingest._init_db()

    # Seed one real non-firewire alert and one self firewire_group alert in news_alerts
    inc_ts = 1797778800  # 2026-12-20T15:00:00Z
    news_ingest.record_alert(
        {
            "rule_id": "nj511_traffic",
            "severity": "moderate",
            "incident_key": "nj511-seaville-crash",
            "title": "Crash on Route 9 in Seaville",
            "summary": "Motor vehicle collision blocking northbound lane in Seaville.",
            "items": [],
            "source_ids": ["nj511"],
            "urls": [],
        },
        now_s=inc_ts + 300,
    )
    news_ingest.record_alert(
        {
            "rule_id": "firewire_group",
            "severity": "moderate",
            "incident_key": "firewire-fw-self",
            "title": "Motor vehicle crash — Seaville",
            "summary": "Self alert must be ignored.",
            "items": [],
            "source_ids": ["firewire_group"],
            "urls": [],
        },
        now_s=inc_ts + 60,
    )

    # Restore real candidate collector (isolated helper stubs it to [])
    monkeypatch.setattr(fw, "_collect_candidates", _REAL_COLLECT_CANDIDATES)

    inc = {
        **_feed_incident(),
        "incident_key": "fw-verify-store",
        "call_type": "mvc",
        "call_type_label": "Motor vehicle crash",
        "municipality": "Seaville",
        "location_public": "Rt 9/Shore Rd",
        "location_reported": "Rt 9/Shore Rd",
        "first_reported_at": "2026-12-20T15:00:00+00:00",
    }
    payload = fw._payload(inc)
    assert payload["verification"] == {
        "status": "corroborated",
        "sources": ["nj511"],
    }


# --- Stage 5: Fail-safes (unmapped alert dedupe + status stale/age) ---


def test_unmapped_incident_alerts_exactly_once(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    alert_file = tmp_path / "unmapped_alerts.json"
    monkeypatch.setattr(fw, "_UNMAPPED_ALERT_FILE", alert_file)
    recorded: list[dict] = []
    monkeypatch.setattr(
        news_ingest,
        "record_alert",
        lambda anomaly, now_s=None: recorded.append(anomaly) or "new",
    )

    inc = {
        **_feed_incident(),
        "incident_key": "fw-unmapped-999",
        "title": "Brush fire — Nowhereville",
        "municipality": "Nowhereville",
        "location_public": "County Rd 999",
        "location_reported": "County Rd 999",
    }
    with _capture_logs("sidecar.firewire", logging.WARNING) as records:
        p1 = fw._payload(inc)
        p2 = fw._payload(inc)

    assert p1["lat"] is None and p1["lon"] is None
    assert p1["geocode_precision"] == "none"
    assert p2["geocode_precision"] == "none"

    # Exactly one alert recorded, one warning logged, persisted in state file
    assert len(recorded) == 1
    assert recorded[0]["rule_id"] == "firewire_unmapped"
    assert recorded[0]["incident_key"] == "fw-unmapped-999"
    assert recorded[0]["title"] == "Unmapped incident: Brush fire — Nowhereville — County Rd 999"

    unmapped_logs = [r for r in records if "firewire_unmapped" in r.getMessage()]
    assert len(unmapped_logs) == 1

    state = json.loads(alert_file.read_text(encoding="utf-8"))
    assert "fw-unmapped-999" in state["alerted"]


def test_status_reports_feed_age_and_stale_flag(tmp_path, monkeypatch):
    _isolate(monkeypatch, tmp_path)
    feed = {
        "schema": "firewire-group-feed/1",
        "generated_at": "2026-12-20T15:00:00+00:00",
        "incidents": [_feed_incident()],
    }
    path = tmp_path / "feed.json"
    path.write_text(json.dumps(feed), encoding="utf-8")
    monkeypatch.setattr(fw, "_FEED_FILE", path)
    fw._cache.update(mtime=None, feed=None)

    # Fresh feed (60s old -> stale False)
    now = time.time()
    os.utime(path, (now - 60, now - 60))
    st_fresh = fw.status()
    assert st_fresh["ok"] is True
    assert st_fresh["stale"] is False
    assert st_fresh["feed_age_s"] is not None
    assert 50.0 <= st_fresh["feed_age_s"] <= 120.0

    # Stale feed (1200s old > 900s -> stale True)
    os.utime(path, (now - 1200, now - 1200))
    fw._cache.update(mtime=None, feed=None)
    st_stale = fw.status()
    assert st_stale["ok"] is True
    assert st_stale["stale"] is True
    assert st_stale["feed_age_s"] is not None
    assert st_stale["feed_age_s"] >= 1190.0
