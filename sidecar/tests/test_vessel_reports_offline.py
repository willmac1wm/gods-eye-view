"""Reported-vessel store (app/vessel_reports.py). Offline: no network.

Fixture reports only — an invented cutter on a fixture date, never a
real movement. The store's job is validation, one-live-report-per-
vessel replacement, the TTL window, and the file-drop scan.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import vessel_reports as vr

NOW_MS = 1797249600000  # 2026-12-14T12:00:00Z, the fixture "now"

REPORT = {
    "vessel": "USCGC Fixture (WMEC 000)",
    "reported_at": "2026-12-14T10:00:00Z",
    "lat": 38.95,
    "lon": -74.90,
    "course_deg": 90,
    "speed_kt": 10,
    "source": "Fixture release",
    "source_ref": "fixture://release/1",
    "uncertainty_nm": 3,
}


def _use_tmp_store(monkeypatch, tmp_path):
    monkeypatch.setattr(vr, "DB_FILE", Path(tmp_path) / "vessel_reports.db")
    monkeypatch.setattr(vr, "INGEST_DIR", Path(tmp_path) / "ingest")
    vr.init_db()


def test_validate_position_report():
    rec = vr.validate_report(REPORT, now_ms=NOW_MS)
    assert rec["vessel_key"] == "uscgc fixture (wmec 000)"
    assert rec["position_kind"] == "position"
    assert rec["lat"] == 38.95 and rec["lon"] == -74.90
    assert rec["reported_at"] == "2026-12-14T10:00:00Z"


def test_validate_area_report_resolves_to_centre():
    rec = vr.validate_report(
        {**REPORT, "lat": None, "lon": None, "area": "Delaware Bay"},
        now_ms=NOW_MS,
    )
    assert rec["position_kind"] == "area"
    assert (rec["lat"], rec["lon"]) == vr.NAMED_AREAS["delaware bay"]


def test_validate_rejects_bad_reports():
    bad = [
        {**REPORT, "vessel": ""},
        {**REPORT, "source": ""},
        {**REPORT, "lat": None},  # lat without lon
        {**REPORT, "lat": 91},
        {**REPORT, "lat": None, "lon": None, "area": "The Moon"},  # unknown area
        {**REPORT, "reported_at": "2026-12-14T14:00:00Z"},  # future
        {**REPORT, "reported_at": "2026-12-11T10:00:00Z"},  # older than TTL
        {**REPORT, "course_deg": 360},
        {**REPORT, "speed_kt": 90},
        {**REPORT, "uncertainty_nm": 0},
    ]
    for payload in bad:
        try:
            vr.validate_report(payload, now_ms=NOW_MS)
        except ValueError:
            continue
        raise AssertionError(f"accepted a bad report: {payload}")


def test_ingest_and_newer_replaces_older(monkeypatch, tmp_path):
    _use_tmp_store(monkeypatch, tmp_path)
    record, replaced = vr.ingest_report(REPORT, now_ms=NOW_MS)
    assert replaced is False
    assert record["origin"] == "api"

    newer = {**REPORT, "reported_at": "2026-12-14T11:00:00Z", "lat": 38.96}
    record, replaced = vr.ingest_report(newer, now_ms=NOW_MS)
    assert replaced is True
    active = vr.active_reports(NOW_MS)
    assert len(active) == 1
    assert active[0]["lat"] == 38.96
    assert active[0]["reported_at"] == "2026-12-14T11:00:00Z"


def test_older_report_never_replaces_newer(monkeypatch, tmp_path):
    _use_tmp_store(monkeypatch, tmp_path)
    vr.ingest_report(
        {**REPORT, "reported_at": "2026-12-14T11:00:00Z"}, now_ms=NOW_MS
    )
    try:
        vr.ingest_report(REPORT, now_ms=NOW_MS)  # the 10:00 report again
    except ValueError as exc:
        assert "stale" in str(exc)
    else:
        raise AssertionError("a stale report was applied over a newer one")
    assert vr.active_reports(NOW_MS)[0]["reported_at"] == "2026-12-14T11:00:00Z"


def test_active_window_drops_expired(monkeypatch, tmp_path):
    _use_tmp_store(monkeypatch, tmp_path)
    vr.ingest_report(REPORT, now_ms=NOW_MS)
    later = NOW_MS + 49 * 3600_000  # past the 48 h TTL
    assert vr.active_reports(later) == []
    payload = vr.active_payload(NOW_MS)
    assert payload["schema"] == "vessel-reports/1"
    assert len(payload["reports"]) == 1


def test_file_drop_scan(monkeypatch, tmp_path):
    _use_tmp_store(monkeypatch, tmp_path)
    ingest = Path(tmp_path) / "ingest"
    ingest.mkdir()
    (ingest / "one.json").write_text(json.dumps(REPORT))
    (ingest / "two.json").write_text(
        json.dumps(
            [
                {
                    **REPORT,
                    "vessel": "USCGC Second Fixture",
                    "reported_at": "2026-12-14T11:30:00Z",
                }
            ]
        )
    )
    (ingest / "bad.json").write_text(json.dumps({"vessel": "No source"}))
    res = vr.scan_ingest_dir(now_ms=NOW_MS)
    assert res["scanned"] == 3
    assert res["ingested"] == 2
    assert len(res["errors"]) == 1
    assert (ingest / "processed" / "one.json").exists()
    assert (ingest / "errors" / "bad.json").exists()
    names = {r["vessel"] for r in vr.active_reports(NOW_MS)}
    assert names == {"USCGC Fixture (WMEC 000)", "USCGC Second Fixture"}
    # A second scan finds nothing left to do.
    assert vr.scan_ingest_dir(now_ms=NOW_MS)["scanned"] == 0
