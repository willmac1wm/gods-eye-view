"""USGS earthquake watcher (app/quake_watch.py). No network.

The fixture is trimmed from a real FDSN response pulled live on
2026-12-14 (the M4.8 Tewksbury mainshock, an M3.7 Gladstone
aftershock and an M2.5 Maryland event, verbatim) plus three shaped
rows that pin the threshold edges: an M1.8 inside the New Jersey
box, an M2.0 in Pennsylvania that must NOT qualify, and an M2.8
quarry blast that must never alert.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import news_ingest
from app import quake_watch as qw

FIXTURE = json.loads(
    (Path(__file__).parent / "fdsn_quakes_fixture.json").read_text(encoding="utf-8")
)
RIVERSIDE_MS = 1761599820777  # newest fixture event (M2.5, Maryland)


def _fixture_fetch(_url):
    return FIXTURE


def test_parse_thresholds():
    events = qw.parse_events(FIXTURE)
    ids = {e["id"] for e in events}
    assert ids == {"us7000ma74", "us7000mab9", "us6000rjt7", "testnj1801"}
    # M2.0 Pennsylvania: inside 250 km but below the radius threshold
    # and outside the NJ box. M2.8 quarry blast: excluded by type.
    assert "testpa2001" not in ids
    assert "testqb2801" not in ids


def test_qualifies_edges():
    # NJ box rule: M1.5 at Cape May Court House qualifies, M1.4 does not.
    assert qw.qualifies(1.5, 39.085, -74.83, "earthquake") is True
    assert qw.qualifies(1.4, 39.085, -74.83, "earthquake") is False
    # Radius rule: M2.5 near Philadelphia qualifies; the same magnitude
    # 400 km away does not.
    assert qw.qualifies(2.5, 39.95, -75.16, "earthquake") is True
    assert qw.qualifies(2.5, 36.0, -80.0, "earthquake") is False
    # Type and missing magnitude never qualify.
    assert qw.qualifies(5.0, 39.085, -74.83, "quarry blast") is False
    assert qw.qualifies(None, 39.085, -74.83, "earthquake") is False


def test_severity_mapping():
    assert qw.severity_for(4.8) == "critical"
    assert qw.severity_for(3.7) == "high"
    assert qw.severity_for(2.5) == "moderate"
    assert qw.severity_for(1.8) == "low"


def test_alert_shape():
    events = {e["id"]: e for e in qw.parse_events(FIXTURE)}
    alert = qw.event_to_alert(events["us7000ma74"])
    assert alert["rule_id"] == "quake_watch"
    assert alert["severity"] == "critical"
    assert alert["incident_key"] == "quake-us7000ma74"
    assert "M4.8 earthquake" in alert["title"]
    assert "Tewksbury" in alert["title"]
    assert "Depth" in alert["summary"]
    assert "mi from Cape May Court House" in alert["summary"]
    assert "local seismometer" in alert["summary"]
    assert "can be revised" in alert["summary"]
    assert alert["source_ids"] == ["usgs_fdsn"]
    assert alert["urls"] == [
        "https://earthquake.usgs.gov/earthquakes/eventpage/us7000ma74"
    ]
    assert alert["items"][0]["publisher"] == "U.S. Geological Survey"


def _recorder(monkeypatch):
    calls = []
    monkeypatch.setattr(
        news_ingest, "record_alert", lambda anomaly, now_s=None: calls.append(anomaly) or "new"
    )
    return calls


def test_poll_cold_start_alerts_only_newest_fresh(monkeypatch, tmp_path):
    calls = _recorder(monkeypatch)
    now_s = RIVERSIDE_MS // 1000 + 600
    counts = qw.poll_once(now_s=now_s, fetch=_fixture_fetch, db_path=tmp_path / "q.db")
    # Cold start: the three older qualifying events are history
    # (> 24 h old) and are marked seen silently; only the fresh
    # Riverside event alerts.
    assert counts["new"] == 1
    assert [c["incident_key"] for c in calls] == ["quake-us6000rjt7"]
    # Second poll at the same instant: nothing re-alerts.
    counts = qw.poll_once(now_s=now_s, fetch=_fixture_fetch, db_path=tmp_path / "q.db")
    assert counts["new"] == 0
    assert counts["seen"] == 4
    assert len(calls) == 1


def test_poll_warm_store_alerts_new_event(monkeypatch, tmp_path):
    calls = _recorder(monkeypatch)
    db = tmp_path / "q.db"
    now_s = RIVERSIDE_MS // 1000 + 600
    qw.poll_once(now_s=now_s, fetch=_fixture_fetch, db_path=db)
    fresh = json.loads(json.dumps(FIXTURE))
    new_ev = dict(fresh["features"][3])  # the shaped NJ-box event
    new_ev["id"] = "testnj9901"
    new_ev["properties"] = dict(new_ev["properties"])
    new_ev["properties"]["time"] = (now_s + 3600) * 1000
    fresh["features"] = fresh["features"] + [new_ev]
    counts = qw.poll_once(
        now_s=now_s + 3600, fetch=lambda _u: fresh, db_path=db
    )
    assert counts["new"] == 1
    assert calls[-1]["incident_key"] == "quake-testnj9901"


def test_poll_magnitude_revision_rerecords(monkeypatch, tmp_path):
    calls = _recorder(monkeypatch)
    db = tmp_path / "q.db"
    now_s = RIVERSIDE_MS // 1000 + 600
    qw.poll_once(now_s=now_s, fetch=_fixture_fetch, db_path=db)
    revised = json.loads(json.dumps(FIXTURE))
    for f in revised["features"]:
        if f["id"] == "us6000rjt7":
            f["properties"]["mag"] = 3.1  # +0.6 revision
    counts = qw.poll_once(now_s=now_s + 300, fetch=lambda _u: revised, db_path=db)
    assert counts["updated"] == 1
    assert calls[-1]["incident_key"] == "quake-us6000rjt7"
    assert "M3.1 earthquake" in calls[-1]["title"]
