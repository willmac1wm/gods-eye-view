"""Offline tests for Cape May County PRESS form-driver (app/press_driver.py)
and its cache-first integration into app/property_report.py.

Uses sanitized HTML fixtures captured from real Cape May County PRESS pages
under sidecar/tests/fixtures/press/ — zero live network calls.
"""
import json
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import press_driver as pd
from app import property_report as pr

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "press"


def _load(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


def _make_happy_transport(log: list | None = None, *, multi_hit: bool = False):
    """Injectable fake transport replaying recorded sanitized PRESS HTML."""
    calls = log if log is not None else []
    idx_html = _load("index.html")
    def_html = _load("default.html")
    dtls_html = _load("property_dtls.html")
    comp_html = _load("show_computer_data.html")
    mod4_html = _load("show_mod4.html")
    rec_html = _load("show_record.html")
    disp_html = _load("display_result.html")

    def fetch(url: str, data=None, referer=None):
        calls.append({"url": url, "method": "POST" if data is not None else "GET", "data": data, "referer": referer})
        if url.endswith("index.aspx"):
            return 200, url, idx_html
        if "Default.aspx" in url and data is None:
            return 200, url, def_html
        if "Default.aspx" in url and data is not None:
            if multi_hit:
                return (
                    200,
                    "https://press.capemaycountynj.gov/PRODPRESS/GoogleWithUC/DisplayResult.aspx?&strMunic=Dennis&dblBkl=94&dblLot=6",
                    disp_html,
                )
            return (
                200,
                "https://press.capemaycountynj.gov/PRODPRESS/GoogleWithUC/PropertyDtls.aspx?&strMunic=Dennis&dblBkl=94&dblLot=6",
                dtls_html,
            )
        if "DisplayResult.aspx" in url and data is not None:
            return (
                200,
                "https://press.capemaycountynj.gov/PRODPRESS/GoogleWithUC/PropertyDtls.aspx?&strMunic=Dennis&dblBkl=94&dblLot=6",
                dtls_html,
            )
        if "ShowComputerData.aspx" in url:
            return 200, url, comp_html
        if "ShowMod4.aspx" in url:
            return 200, url, mod4_html
        if "ShowRecord.aspx" in url:
            return 200, url, rec_html
        raise AssertionError(f"Unexpected URL in offline test: {url}")

    return fetch


def test_parse_pin_and_municipality_map():
    assert len(pd.MUN_CODE_TO_PRESS) == 16
    assert pd.MUN_CODE_TO_PRESS["0504"] == "Dennis"
    assert pd.MUN_CODE_TO_PRESS["0508"] == "Ocean City"
    assert pd.MUN_CODE_TO_PRESS["0510"] == "Stone Harbor"
    assert pd.MUN_CODE_TO_PRESS["0511"] == "Upper Township"

    p = pd.parse_pin("0504_94_6")
    assert p == {
        "pin": "0504_94_6",
        "mun_code": "0504",
        "municipality": "Dennis",
        "block": "94",
        "lot": "6",
        "qualifier": "",
    }
    p_norm = pd.parse_pin("0504_0094_06.00")
    assert p_norm["block"] == "94" and p_norm["lot"] == "6"

    p_qual = pd.parse_pin("0508_70.25_23_C0001")
    assert p_qual["municipality"] == "Ocean City"
    assert p_qual["block"] == "70.25"
    assert p_qual["lot"] == "23"
    assert p_qual["qualifier"] == "C0001"

    assert pd.parse_pin("") is None
    assert pd.parse_pin("0504_94") is None


def test_invalid_pin_returns_honest_failure(tmp_path):
    called = []

    def no_call(*args):
        called.append(args)
        raise AssertionError("should not hit transport")

    res = pd.lookup("bad-pin", fetch=no_call, cache_dir=tmp_path)
    assert res["status"] == "invalid_pin"
    assert "Invalid PAMS_PIN" in res["reason"]
    assert all(not f["available"] and f["value"] is None for f in res["fields"].values())
    assert called == []

    res_mun = pd.lookup("9999_1_1", fetch=no_call, cache_dir=tmp_path)
    assert res_mun["status"] == "invalid_pin"
    assert "9999" in res_mun["reason"]
    assert called == []


def test_full_webforms_flow_against_recorded_fixtures(tmp_path):
    calls = []
    fetch = _make_happy_transport(calls)
    fixed_now = datetime(2026, 12, 21, 16, 30, 0, tzinfo=timezone.utc)

    res = pd.lookup("0504_94_6", fetch=fetch, cache_dir=tmp_path, now=fixed_now)

    assert res["status"] == "ok"
    assert res["cached"] is False
    assert res["source"] == "Cape May County PRESS"
    assert res["fetched_date"] == "2026-12-21"
    assert res["fetched_at"] == "2026-12-21T16:30:00Z"

    # Verify the exact WebForms request sequence and ViewState carriage.
    assert len(calls) == 6
    assert calls[0]["method"] == "GET" and calls[0]["url"].endswith("index.aspx")
    assert calls[1]["method"] == "GET" and "GoogleWithUC/Default.aspx" in calls[1]["url"]
    assert calls[2]["method"] == "POST" and "GoogleWithUC/Default.aspx" in calls[2]["url"]
    post_data = calls[2]["data"]
    assert post_data["__VIEWSTATE"] == "FIXTURE_VIEWSTATE_DEFAULT"
    assert post_data["__VIEWSTATEGENERATOR"] == "C8F10E00"
    assert post_data["__EVENTVALIDATION"] == "FIXTURE_EVENTVALIDATION_DEFAULT"
    assert post_data["ctl00$ContentPlaceHolder1$ddlMunicp"] == "Dennis"
    assert post_data["ctl00$ContentPlaceHolder1$txtBlock"] == "94"
    assert post_data["ctl00$ContentPlaceHolder1$txtLot"] == "6"
    assert post_data["hidCurrTab"] == "2"
    assert post_data["ctl00$ContentPlaceHolder1$btnSearch"] == "Submit"
    assert "ShowComputerData.aspx" in calls[3]["url"]
    assert "ShowMod4.aspx?p=90001" in calls[4]["url"]
    assert "ShowRecord.aspx" in calls[5]["url"]

    # Verify every parsed field + per-field availability shape.
    fields = res["fields"]
    assert fields["owner_name"] == {"value": "SAMPLE, JANE & JOHN", "available": True}
    assert fields["mailing_address"] == {
        "value": "100 BAYSHORE RD, CAPE MAY COURT HOUSE, NJ 08210",
        "available": True,
    }
    assert fields["property_location"] == {"value": "100 BAYSHORE RD", "available": True}
    assert fields["living_area_sqft"] == {"value": 2450, "available": True}
    assert fields["year_built"] == {"value": 1995, "available": True}
    assert fields["lot_acres"] == {"value": 0.35, "available": True}
    assert fields["lot_desc"] == {"value": ".35AC", "available": True}
    assert fields["building_desc"] == {"value": "1S-F", "available": True}
    assert fields["property_class"] == {"value": "2", "available": True}
    assert fields["zone"] == {"value": "VR", "available": True}

    assess = fields["assessment"]
    assert assess["available"] is True
    assert assess["value"]["year"] == 2022
    assert assess["value"]["land"] == 100000
    assert assess["value"]["improvements"] == 250000
    assert assess["value"]["total"] == 350000
    assert assess["value"]["assessed"] == 350000
    assert assess["value"]["exemption"] == 0
    assert len(assess["value"]["history"]) == 4

    deeds = fields["deeds"]
    assert deeds["available"] is True
    assert len(deeds["value"]) == 2
    latest_deed = deeds["value"][0]
    assert latest_deed == {
        "book": "4100",
        "page": "123",
        "instrument_number": "2020999001",
        "type": "DEED STANDARD",
        "sale_date": "2020-08-14",
        "recorded_date": "2020-08-21",
        "price": 310000,
        "grantor": "PRIOR ALEX; PRIOR MORGAN",
        "grantee": "SAMPLE JANE; SAMPLE JOHN",
    }
    older_deed = deeds["value"][1]
    assert older_deed["book"] == "2900"
    assert older_deed["page"] == "210"
    assert older_deed["price"] == 145000
    assert older_deed["sale_date"] == "2001-04-12"
    assert older_deed["recorded_date"] == "2001-04-19"
    # Second deed's grantor/grantee was not fetched — stays None, never fabricated.
    assert older_deed["grantor"] is None
    assert older_deed["grantee"] is None


def test_multi_hit_display_result_selects_exact_row(tmp_path):
    calls = []
    fetch = _make_happy_transport(calls, multi_hit=True)
    res = pd.lookup("0504_94_6", fetch=fetch, cache_dir=tmp_path)

    assert res["status"] == "ok"
    assert res["fields"]["owner_name"]["value"] == "SAMPLE, JANE & JOHN"
    # Extra POST to DisplayResult.aspx selecting row ctl07 (Block 94, Lot 6).
    disp_post = [c for c in calls if "DisplayResult.aspx" in c["url"] and c["method"] == "POST"]
    assert len(disp_post) == 1
    assert disp_post[0]["data"]["ctl00$ContentPlaceHolder1$gvAddrs$ctl07$chkSelect"] == "on"
    assert disp_post[0]["data"]["ctl00$ContentPlaceHolder1$btnSubmit"] == "View Selected"


def test_multi_hit_without_matching_row_returns_not_found(tmp_path):
    fetch = _make_happy_transport(multi_hit=True)
    # Block 94, Lot 99 does not exist in display_result.html.
    res = pd.lookup("0504_94_99", fetch=fetch, cache_dir=tmp_path)
    assert res["status"] == "not_found"
    assert "candidate rows" in res["reason"]
    assert all(not f["available"] for f in res["fields"].values())


def test_per_field_availability_when_subtabs_fail_or_fields_blank(tmp_path):
    idx_html = _load("index.html")
    def_html = _load("default.html")
    dtls_html = _load("property_dtls.html")

    def partial_fetch(url, data=None, referer=None):
        if url.endswith("index.aspx"):
            return 200, url, idx_html
        if "Default.aspx" in url and data is None:
            return 200, url, def_html
        if "Default.aspx" in url and data is not None:
            return 200, "https://press.capemaycountynj.gov/PRODPRESS/GoogleWithUC/PropertyDtls.aspx", dtls_html
        # Sub-tabs fail (HTTP 500): driver must degrade gracefully per field!
        return 500, url, "Server Error"

    res = pd.lookup("0504_94_6", fetch=partial_fetch, cache_dir=tmp_path)
    assert res["status"] == "ok"
    f = res["fields"]
    # Fields from PropertyDtls.aspx are available:
    assert f["owner_name"] == {"value": "SAMPLE, JANE & JOHN", "available": True}
    assert f["living_area_sqft"] == {"value": 2450, "available": True}
    assert f["year_built"] == {"value": 1995, "available": True}
    assert f["assessment"]["available"] is True
    assert f["assessment"]["value"]["total"] == 350000
    assert f["deeds"]["available"] is True
    assert f["deeds"]["value"][0]["book"] == "4100"
    assert f["deeds"]["value"][0]["grantor"] is None
    # Fields that only live on ShowMod4.aspx are honestly unavailable:
    assert f["mailing_address"] == {"value": None, "available": False}
    assert f["lot_acres"] == {"value": None, "available": False}
    assert f["lot_desc"] == {"value": None, "available": False}
    assert f["building_desc"] == {"value": None, "available": False}
    assert f["zone"] == {"value": None, "available": False}


def test_lot_acres_never_guessed_from_dimensions():
    mod4_dims_only = _load("show_mod4.html").replace(".35AC", "53X100")
    parsed = pd.parse_show_mod4(mod4_dims_only)
    assert parsed["lot_desc"] == "53X100"
    assert parsed["lot_acres"] is None


def test_disk_cache_hit_miss_ttl_and_corrupt_recovery(tmp_path):
    calls = []
    fetch = _make_happy_transport(calls)
    t0 = datetime(2026, 12, 21, 12, 0, 0, tzinfo=timezone.utc)

    # First call: cache miss -> fetches and writes disk cache.
    r1 = pd.lookup("0504_94_6", fetch=fetch, cache_dir=tmp_path, now=t0)
    assert r1["status"] == "ok" and r1["cached"] is False
    assert len(calls) == 6
    cache_file = tmp_path / "0504_94_6.json"
    assert cache_file.is_file()

    # Second call: cache hit -> zero network calls even with a raising transport.
    def boom(*args):
        raise AssertionError("cache hit must not call transport")

    r2 = pd.lookup("0504_94_6", fetch=boom, cache_dir=tmp_path, now=t0 + timedelta(days=5))
    assert r2["status"] == "ok" and r2["cached"] is True
    assert r2["fetched_date"] == "2026-12-21"
    assert r2["fields"]["owner_name"] == {"value": "SAMPLE, JANE & JOHN", "available": True}

    # Expired TTL: re-fetches cleanly.
    r3 = pd.lookup(
        "0504_94_6",
        fetch=fetch,
        cache_dir=tmp_path,
        max_age_days=30,
        now=t0 + timedelta(days=31),
    )
    assert r3["status"] == "ok" and r3["cached"] is False
    assert len(calls) == 12

    # Corrupt cache file degrades gracefully to a cache miss.
    cache_file.write_text("{not valid json", encoding="utf-8")
    r4 = pd.lookup("0504_94_6", fetch=fetch, cache_dir=tmp_path, now=t0 + timedelta(days=32))
    assert r4["status"] == "ok" and r4["cached"] is False
    assert len(calls) == 18


def test_failure_shapes_not_found_http403_network_and_missing_viewstate(tmp_path):
    # 1. Parcel not found (real PRESS Default.aspx error span).
    idx_html = _load("index.html")
    def_html = _load("default.html")
    nf_html = _load("not_found.html")

    def nf_fetch(url, data=None, referer=None):
        if url.endswith("index.aspx"):
            return 200, url, idx_html
        if data is None:
            return 200, url, def_html
        return 200, url, nf_html

    res_nf = pd.lookup("0504_99999_99999", fetch=nf_fetch, cache_dir=tmp_path)
    assert res_nf["status"] == "not_found"
    assert "No matching property record found" in res_nf["reason"]
    assert all(not f["available"] for f in res_nf["fields"].values())
    # Failures are not cached on disk.
    assert not (tmp_path / "0504_99999_99999.json").exists()

    # 2. HTTP 403 (e.g. rejected headers / WAF block).
    res_403 = pd.lookup("0504_94_6", fetch=lambda u, d=None, r=None: (403, u, "Forbidden"), cache_dir=tmp_path)
    assert res_403["status"] == "unavailable"
    assert "HTTP 403" in res_403["reason"]
    assert all(not f["available"] for f in res_403["fields"].values())
    assert not (tmp_path / "0504_94_6.json").exists()

    # 3. Network exception (DNS / timeout / connection reset).
    def net_boom(url, data=None, referer=None):
        raise OSError("connection timed out")

    res_err = pd.lookup("0504_94_6", fetch=net_boom, cache_dir=tmp_path)
    assert res_err["status"] == "unavailable"
    assert "connection timed out" in res_err["reason"]
    assert all(not f["available"] for f in res_err["fields"].values())

    # 4. Missing __VIEWSTATE on Default.aspx (flow break / markup drift).
    def broken_form(url, data=None, referer=None):
        if url.endswith("index.aspx"):
            return 200, url, idx_html
        return 200, url, "<html><body><form>No viewstate here</form></body></html>"

    res_vs = pd.lookup("0504_94_6", fetch=broken_form, cache_dir=tmp_path)
    assert res_vs["status"] == "unavailable"
    assert "__VIEWSTATE" in res_vs["reason"]

    # 5. Unexpected HTML on detail response (no primary table).
    def broken_detail(url, data=None, referer=None):
        if url.endswith("index.aspx"):
            return 200, url, idx_html
        if data is None:
            return 200, url, def_html
        return 200, url, "<html><body>Maintenance page</body></html>"

    res_dtl = pd.lookup("0504_94_6", fetch=broken_detail, cache_dir=tmp_path)
    assert res_dtl["status"] == "unavailable"
    assert "property detail summary table" in res_dtl["reason"]


# --- property_report.report() enrichment integration -----------------------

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

SAMPLE_ROW = (
    "0504_94_6", "DENNIS TWP", "CAPE MAY", "15F", None, 0.4, 1999, 95000,
    239600, 334600, 245000, "191017", "Z", ".40AC", "1S-F", 1,
    "130 COUNTY RD", 39.1740, -74.8121, 2,
    "Roads, bare ground & open fields", 0.147, 3.8, 0.177, 1,
)


def _setup_store(tmp_path, monkeypatch):
    db = tmp_path / "property_store.sqlite"
    con = sqlite3.connect(str(db))
    con.executescript(SCHEMA)
    con.execute("INSERT INTO parcels VALUES (" + ",".join("?" * 25) + ")", SAMPLE_ROW)
    con.commit()
    con.close()
    monkeypatch.setattr(pr, "_STORE_FILE", db)
    return db


def _fema_ok(url):
    if "hazards.fema.gov" in url:
        return {"features": [{"attributes": {
            "FLD_ZONE": "X", "ZONE_SUBTY": "AREA OF MINIMAL FLOOD HAZARD",
            "SFHA_TF": "F", "DFIRM_ID": "34009C", "STATIC_BFE": -9999}}]}
    return {"value": "12.4"}


def test_property_report_enrichment_cache_first_and_unavailable(tmp_path, monkeypatch):
    _setup_store(tmp_path, monkeypatch)
    cache_dir = tmp_path / "press_cache"
    calls = []
    fetch = _make_happy_transport(calls)

    # First report() call with press_fetch populates enrichment + caches it.
    rep1 = pr.report(
        "0504_94_6",
        fetch_json=_fema_ok,
        press_fetch=fetch,
        press_cache_dir=cache_dir,
    )
    assert rep1["ok"] is True
    assert rep1["enrichment"] == rep1["sections"]["enrichment"]
    e1 = rep1["enrichment"]
    assert e1["available"] is True
    assert e1["status"] == "live"
    assert e1["source"] == "Cape May County PRESS"
    assert e1["fetched_date"] is not None
    assert e1["fields"]["owner_name"] == {"value": "SAMPLE, JANE & JOHN", "available": True}
    assert e1["fields"]["living_area_sqft"] == {"value": 2450, "available": True}
    assert len(calls) == 6

    # Second report() call serves enrichment from disk cache without hitting PRESS.
    def boom(*args):
        raise AssertionError("cached report must not re-hit PRESS")

    rep2 = pr.report(
        "0504_94_6",
        fetch_json=_fema_ok,
        press_fetch=boom,
        press_cache_dir=cache_dir,
    )
    e2 = rep2["enrichment"]
    assert e2["available"] is True
    assert e2["status"] == "cached"
    assert e2["cached"] is True
    assert e2["fields"]["mailing_address"]["value"] == "100 BAYSHORE RD, CAPE MAY COURT HOUSE, NJ 08210"

    # When PRESS is unreachable and uncached, enrichment says so plainly and
    # the rest of the report is completely unaffected.
    empty_cache = tmp_path / "empty_cache"
    rep_down = pr.report(
        "0504_94_6",
        fetch_json=_fema_ok,
        press_fetch=lambda u, d=None, r=None: (_ for _ in ()).throw(OSError("PRESS down")),
        press_cache_dir=empty_cache,
    )
    assert rep_down["ok"] is True
    e_down = rep_down["enrichment"]
    assert e_down["available"] is False
    assert e_down["status"] == "unavailable"
    assert e_down["source"] == "Cape May County PRESS"
    assert "unavailable" in e_down["label"].lower()
    assert all(not f["available"] for f in e_down["fields"].values())
    # Core MOD-IV + FEMA + USGS sections are untouched.
    assert rep_down["headline"]["assessment"]["total"] == 334600.0
    assert rep_down["headline"]["flood"]["zone"] == "X"
    assert rep_down["headline"]["elevation"]["elevation_ft"] == 12.4
