"""Fire Wire group bridge (app/dispatch_parse.py extensions +
app/firewire_group.py). No network, no Facebook.

The worked example is the 2026-12-13 Stone Harbor second-alarm
condo fire exactly as posted to the group: the dispatch post and the
comment updates that carried its escalation.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import dispatch_parse as dp
from app import firewire_group as fw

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


def test_alert_shape_uses_block_level_only():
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
    monkeypatch.setattr(fw, "_FEED_FILE", tmp_path / "nope.json")
    fw._cache.update(mtime=None, feed=None)
    assert fw.incidents() == []
    st = fw.status()
    assert st["ok"] is False and st["feed_present"] is False
