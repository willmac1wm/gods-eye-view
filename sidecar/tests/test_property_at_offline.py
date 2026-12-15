"""Property File click lookup (app/property_report.py lookup_at). Offline:
the same tiny fixture store as test_property_report_offline.py — the two
published sample parcels. The store carries centroids, not boundaries, so
a click resolves to the nearest centroid inside the radius and says its
distance; clicks beyond every centroid honestly find nothing.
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


def test_click_on_a_parcel_resolves_it_with_its_distance(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    # ~55 m north of the County Rd centroid: inside the default radius.
    hit = pr.lookup_at(39.1745, -74.8121)
    assert hit["ok"] is True
    assert hit["found"] is True
    assert hit["parcel"]["pin"] == "0504_94_6"
    assert hit["parcel"]["address"] == "130 COUNTY RD"
    assert 40 < hit["distance_m"] < 70
    assert hit["parcel"]["centroid"] == {"lat": 39.1740, "lon": -74.8121}


def test_click_between_parcels_picks_the_nearest(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    # Much closer to Seabright than to County Rd, with a wide radius.
    hit = pr.lookup_at(39.2900, -74.5560, radius_m=1000)
    assert hit["found"] is True
    assert hit["parcel"]["pin"] == "0508_70.25_23"


def test_click_off_parcel_is_an_honest_miss(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    # Delaware Bay, west of Cape May: no centroid within the default radius.
    miss = pr.lookup_at(39.1000, -74.9500)
    assert miss["ok"] is True
    assert miss["found"] is False
    assert miss["parcel"] is None


def test_invalid_coordinates_are_refused_not_guessed(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    assert pr.lookup_at("north", -74.8)["error"] == "invalid_coordinates"
    assert pr.lookup_at(91.0, -74.8)["error"] == "invalid_coordinates"
    assert pr.lookup_at(None, None)["error"] == "invalid_coordinates"


def test_radius_is_clamped_to_the_documented_ceiling(tmp_path, monkeypatch):
    _fixture(tmp_path, monkeypatch)
    out = pr.lookup_at(39.1000, -74.9500, radius_m=50_000)
    assert out["radius_m"] == pr.LOOKUP_AT_MAX_RADIUS_M
