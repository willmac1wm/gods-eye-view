"""Property File reports (app/property_report.py). Offline: a tiny fixture
store with the two published sample parcels; FEMA/USGS are injected fakes.

Samples (property-file/SOURCES.md, verified Dec 13 2026):
  A 0504_94_6      130 County Rd, Dennis Twp — sale $245,000 2019-10-17 Z,
                   assessment total 334,600, centroid 39.1740,-74.8121,
                   inside Land Watch grid (class 2).
  B 0508_70.25_23  346 Seabright Rd, Ocean City — sale $2,025,000
                   2020-06-15 Z, assessment total 1,829,100, centroid
                   39.2903,-74.5556, OUTSIDE the Land Watch grid (ends
                   74.597W) — land fields must be null + honest label.
"""
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import property_report as pr

SCHEMA = """
CREATE TABLE parcels (
  pin TEXT PRIMARY KEY, mun_name TEXT, county TEXT, prop_class TEXT,
  prop_use TEXT, calc_acre REAL, yr_constr REAL, land_val REAL,
  imprvt_val REAL, net_value REAL, sale_price REAL, deed_date TEXT,
  sales_code TEXT, land_desc TEXT, bldg_desc TEXT, dwell REAL,
  prop_loc TEXT, lat REAL, lon REAL, land_class INTEGER,
  land_class_name TEXT, land_change REAL, hotspot_distance_km REAL,
  hotspot_mean_change REAL, in_landwatch_window INTEGER NOT NULL DEFAULT 0
);
"""

ROWS = [
    ("0504_94_6", "DENNIS TWP", "CAPE MAY", "15F", None, 0.4, 1999, 95000,
     239600, 334600, 245000, "191017", "Z", ".40AC", "1S-F", 1,
     "130 COUNTY RD", 39.1740, -74.8121, 2,
     "Roads, bare ground & open fields", 0.147, 3.8, 0.177, 1),
    ("0508_70.25_23", "OCEAN CITY CITY", "CAPE MAY", "2", None, 0.1217,
     1940, 626000, 1203100, 1829100, 2025000, "200615", "Z", "53X100",
     "3S-F-AG", 1, "346 SEABRIGHT RD", 39.2903, -74.5556, None, None,
     None, None, None, 0),
    # Search fixtures (Dec 16 2026): suffix spelled out (COURT) in a postal
    # place (North Cape May) the store's town field calls LOWER TWP, and the
    # county courthouse — the public example address.
    ("0505_496.29_13", "LOWER TWP", "CAPE MAY", "2", None, 0.25,
     1990, 80000, 200000, 280000, 300000, "150601", "Z", "50X100",
     "1S-F", 1, "8 MERGANSER COURT", 38.9770, -74.9580, None, None,
     None, None, None, 0),
    ("0506_12_1", "MIDDLE TWP", "CAPE MAY", "15C", None, 5.0,
     1968, 500000, 2000000, 2500000, 0, None, "26", "5AC",
     "PUB", 0, "4 MOORE RD", 39.0826, -74.8235, None, None,
     None, None, None, 0),
]


def _fixture(tmp_path, monkeypatch):
    db = tmp_path / "property_store.sqlite"
    con = sqlite3.connect(str(db))
    con.executescript(SCHEMA)
    con.executemany(
        "INSERT INTO parcels VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ROWS,
    )
    con.commit()
    con.close()
    monkeypatch.setattr(pr, "_STORE_FILE", db)
    return db


def _fema_ok(url):
    assert "hazards.fema.gov" in url or "epqs" in url
    if "hazards.fema.gov" in url:
        return {"features": [{"attributes": {
            "FLD_ZONE": "X", "ZONE_SUBTY": "AREA OF MINIMAL FLOOD HAZARD",
            "SFHA_TF": "F", "DFIRM_ID": "34009C", "STATIC_BFE": -9999}}]}
    return {"value": "12.4"}


def _boom(url):
    raise RuntimeError("network down")


def test_headline_figures_match_published_sheets(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    a = pr.report("0504_94_6", fetch_json=_fema_ok)
    assert a["headline"]["last_sale"] == {
        "price": 245000.0, "date": "2019-10-17", "sales_code": "Z",
        "code_note": a["headline"]["last_sale"]["code_note"],
        "nominal": False,
    }
    assert "non-arm" in a["headline"]["last_sale"]["code_note"]
    assert a["headline"]["assessment"] == {
        "land": 95000.0, "improvements": 239600.0, "total": 334600.0}
    assert a["block_lot"] == {"mun_code": "0504", "block": "94", "lot": "6"}
    assert a["headline"]["lot"] == {"acres": 0.4, "land_desc": ".40AC"}
    assert a["headline"]["building"]["yr_constr"] == 1999
    b = pr.report("0508_70.25_23", fetch_json=_fema_ok)
    assert b["headline"]["last_sale"]["price"] == 2025000.0
    assert b["headline"]["last_sale"]["date"] == "2020-06-15"
    assert b["headline"]["assessment"]["total"] == 1829100.0
    assert b["block_lot"]["block"] == "70.25" and b["block_lot"]["lot"] == "23"


def test_land_inside_and_outside_grid(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    a = pr.report("0504_94_6", fetch_json=_fema_ok)
    land = a["headline"]["land"]
    assert land["in_window"] is True
    assert land["character_class"] == "Roads, bare ground & open fields"
    assert land["change_2017_2025"] == 0.147
    assert "v2.1" in land["change_caveat"] and "6" in land["change_caveat"]
    assert land["nearest_hotspot"] == {"distance_km": 3.8, "mean_change": 0.177}
    b = pr.report("0508_70.25_23", fetch_json=_fema_ok)
    land_b = b["headline"]["land"]
    assert land_b["in_window"] is False
    assert land_b["character_class"] is None
    assert land_b["change_2017_2025"] is None
    assert land_b["nearest_hotspot"] is None
    assert land_b["label"] == pr.OUTSIDE_GRID_LABEL
    assert "74.597" in land_b["label"]


def test_honest_labels_present(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    a = pr.report("0504_94_6", fetch_json=_fema_ok)
    blob = str(a)
    assert "County Clerk" in a["sections"]["ownership"]["owner_name"]
    assert "not in local extract" in a["sections"]["taxes"]["tax_billed"]
    assert "SDL" in a["sections"]["permits"]
    assert "lien search" in a["sections"]["violations_liens"]
    assert "PRC" in a["sections"]["building"]["living_area"]
    assert "zoning officer" in a["sections"]["zoning"]
    assert "not a title commitment" in a["disclaimer"]
    assert "No storm/fire events keyed to this parcel" in a["event_history"]["label"]


def test_registry_labels_and_no_counts(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    for pin in ("0504_94_6", "0508_70.25_23"):
        a = pr.report(pin, fetch_json=_fema_ok)
        labels = " ".join(a["registry"]["labels"])
        assert "Tier 1" in labels and "none published, not none present" in labels
        assert "can lag a move" in labels
        assert "not a guarantee of safety" in labels
        assert "threaten, intimidate" in labels
        # No registry counts anywhere in the payload — they were never run.
        reg = a["registry"]
        assert set(reg.keys()) == {"line", "official_url", "labels"}
        assert not any(isinstance(v, (int, float)) for v in reg.values())


def test_fema_failure_degrades_to_label(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    a = pr.report("0504_94_6", fetch_json=_boom)
    assert a["headline"]["flood"]["status"] == "unavailable"
    assert "no zone is asserted" in a["headline"]["flood"]["label"].lower() or \
        "unavailable" in a["headline"]["flood"]["label"]
    assert a["headline"]["flood"].get("zone") is None
    assert a["headline"]["elevation"]["status"] == "unavailable"
    # Rest of the report still renders.
    assert a["headline"]["assessment"]["total"] == 334600.0


def test_fema_live_payload_shape(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    a = pr.report("0504_94_6", fetch_json=_fema_ok)
    f = a["headline"]["flood"]
    assert f["status"] == "live" and f["zone"] == "X" and f["sfha"] is False
    assert f["dfirm_id"] == "34009C" and f["static_bfe"] is None
    assert a["headline"]["elevation"]["elevation_ft"] == 12.4


def test_search(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    hits = pr.search("county rd")
    assert hits["count"] == 1 and hits["results"][0]["pin"] == "0504_94_6"
    hits = pr.search("0508_70.25_23")
    assert hits["count"] == 1 and hits["results"][0]["address"] == "346 SEABRIGHT RD"
    assert pr.search("")["count"] == 0
    assert pr.report("9999_1_1", fetch_json=_fema_ok) is None


def _pins(data):
    return [r["pin"] for r in data["results"]]


def test_search_full_postal_addresses(tmp_path, monkeypatch):
    """Dec 16 2026 acceptance: the way people actually type an address."""
    _fixture(tmp_path, monkeypatch)
    # Full postal form: abbreviated suffix + place + state + ZIP.
    hits = pr.search("8 merganser ct north cape may nj 08204")
    assert _pins(hits) == ["0505_496.29_13"] and hits["match"] == "normalized"
    # Abbreviated and spelled-out suffixes both find the spelled-out store row.
    assert _pins(pr.search("8 merganser ct")) == ["0505_496.29_13"]
    assert _pins(pr.search("8 Merganser Court")) == ["0505_496.29_13"]
    # Spelled-out ROAD + the multiword place name the store never carries.
    hits = pr.search("4 Moore Road Cape May Court House")
    assert _pins(hits) == ["0506_12_1"] and hits["match"] == "normalized"
    # Type-ahead partial street token still lands (normalized tier).
    assert _pins(pr.search("8 merg ct")) == ["0505_496.29_13"]


def test_search_regressions_still_work(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    assert _pins(pr.search("8 merganser")) == ["0505_496.29_13"]
    assert _pins(pr.search("merganser")) == ["0505_496.29_13"]
    assert _pins(pr.search("4 moore rd")) == ["0506_12_1"]
    assert _pins(pr.search("0505_496.29_13")) == ["0505_496.29_13"]
    assert _pins(pr.search("496.29_13")) == ["0505_496.29_13"]


def test_search_geocode_fallback(tmp_path, monkeypatch):
    """A wrong-suffix full address falls back to geocode + nearest parcel."""
    _fixture(tmp_path, monkeypatch)
    monkeypatch.setattr(pr, "_geocode_address", lambda q: (38.9770, -74.9580))
    hits = pr.search("8 merganser cove north cape may nj")
    assert _pins(hits) == ["0505_496.29_13"]
    assert hits["match"] == "geocode"
    assert hits["results"][0]["via"] == "geocode"
    # Geocoder unavailable: an honest empty answer, never an exception.
    monkeypatch.setattr(pr, "_geocode_address", lambda q: None)
    hits = pr.search("8 merganser cove north cape may nj")
    assert hits["count"] == 0 and hits["match"] == "none"


def test_missing_store_envelope(tmp_path, monkeypatch):
    monkeypatch.setattr(pr, "_STORE_FILE", tmp_path / "nope.sqlite")
    for result in (pr.search("county"), pr.report("0504_94_6"), pr.status()):
        assert result["ok"] is False and result["configured"] is False
        assert result["state"] == "waiting_on_store"


def test_deed_date_and_tenure():
    assert pr.decode_deed_date("191017") == "2019-10-17"
    assert pr.decode_deed_date("200615") == "2020-06-15"
    assert pr.decode_deed_date(None) is None
    assert pr.decode_deed_date("999999") is None
    from datetime import date
    assert pr.tenure_years("2019-10-17", today=date(2026, 12, 13)) == 7.2


# --- Dec 2026 data-correctness fixes -------------------------------------
# Sample C is the Wawa parcel (2500 RT 9, Dennis Twp): the MOD-IV roll
# carries sale_price $1 with a BLANK sales code (a nominal conveyance).
# Before the fix it rendered a bare "$1 last sale" with no caveat —
# 15,315 parcels in the live store share that shape ($0/$1 price, non-Z
# code). Sample A's flood values below are the ones verified live
# against FEMA NFHL for its centroid (Zone X, DFIRM 34009C).

SCHEMA_FLOOD = """
CREATE TABLE parcels (
  pin TEXT PRIMARY KEY, mun_name TEXT, county TEXT, prop_class TEXT,
  prop_use TEXT, calc_acre REAL, yr_constr REAL, land_val REAL,
  imprvt_val REAL, net_value REAL, sale_price REAL, deed_date TEXT,
  sales_code TEXT, land_desc TEXT, bldg_desc TEXT, dwell REAL,
  prop_loc TEXT, lat REAL, lon REAL, land_class INTEGER,
  land_class_name TEXT, land_change REAL, hotspot_distance_km REAL,
  hotspot_mean_change REAL, in_landwatch_window INTEGER NOT NULL DEFAULT 0,
  flood_zone TEXT, flood_zone_subtype TEXT, flood_sfha INTEGER,
  flood_dfirm_id TEXT, flood_static_bfe REAL
);
"""

ROW_WAWA = ("0504_244_8.01", "DENNIS TWP", "CAPE MAY", "4A", "733", 7.37,
            None, 368000, 383500, 751500, 1, "050915", None, "7.37AC",
            "WAWA", 1, "2500 RT 9", 39.1758, -74.7313, 7,
            "Towns, beach & developed coast", 0.183, 1.89, 0.152, 1,
            None, None, None, None, None)

ROW_A_STORED = ROWS[0] + ("X", "AREA OF MINIMAL FLOOD HAZARD", 0, "34009C", None)


def _fixture_flood(tmp_path, monkeypatch, rows):
    db = tmp_path / "property_store.sqlite"
    con = sqlite3.connect(str(db))
    con.executescript(SCHEMA_FLOOD)
    con.executemany(
        "INSERT INTO parcels VALUES ("
        + ",".join("?" * 30) + ")",
        rows,
    )
    con.commit()
    con.close()
    monkeypatch.setattr(pr, "_STORE_FILE", db)
    return db


def test_nominal_sale_gets_flag_and_note(tmp_path, monkeypatch):
    _fixture_flood(tmp_path, monkeypatch, [ROW_WAWA])
    c = pr.report("0504_244_8.01", fetch_json=_fema_ok)
    sale = c["headline"]["last_sale"]
    assert sale["price"] == 1.0 and sale["date"] == "2005-09-15"
    assert sale["sales_code"] is None
    assert sale["nominal"] is True
    assert sale["code_note"] == pr.NOMINAL_NOTE
    assert "non-market transfer" in sale["code_note"]
    # The assessment side was never wrong and must not move.
    assert c["headline"]["assessment"]["total"] == 751500.0
    assert c["headline"]["building"]["prop_class"] == "4A"


def test_stored_flood_served_without_network(tmp_path, monkeypatch):
    _fixture_flood(tmp_path, monkeypatch, [ROW_A_STORED])
    a = pr.report("0504_94_6", fetch_json=_boom)
    f = a["headline"]["flood"]
    assert f["status"] == "stored"
    assert f["zone"] == "X"
    assert f["zone_subtype"] == "AREA OF MINIMAL FLOOD HAZARD"
    assert f["sfha"] is False and f["dfirm_id"] == "34009C"
    assert f["static_bfe"] is None
    # Elevation has no stored form and still degrades honestly.
    assert a["headline"]["elevation"]["status"] == "unavailable"


def test_live_flood_picks_most_severe_zone(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)

    def _fema_overlap(url):
        if "hazards.fema.gov" in url:
            return {"features": [
                {"attributes": {
                    "FLD_ZONE": "X", "ZONE_SUBTY": "AREA OF MINIMAL FLOOD HAZARD",
                    "SFHA_TF": "F", "DFIRM_ID": "34009C", "STATIC_BFE": -9999}},
                {"attributes": {
                    "FLD_ZONE": "AE", "ZONE_SUBTY": None,
                    "SFHA_TF": "T", "DFIRM_ID": "34009C", "STATIC_BFE": 9}},
            ]}
        return {"value": "12.4"}

    a = pr.report("0504_94_6", fetch_json=_fema_overlap)
    f = a["headline"]["flood"]
    assert f["status"] == "live"
    assert f["zone"] == "AE" and f["sfha"] is True and f["static_bfe"] == 9
