"""Flood bake-in for build_property_store.py: point-in-polygon join,
overlap severity, holes. Run with pytest or the sidecar-style runner:
    python3 -m pytest tools/property/test_build_property_store.py
Pure stdlib; the builder module is loaded by path (it only imports
pandas/rasterio inside main(), so importing it is dependency-free).
"""
import importlib.util
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "build_property_store",
    Path(__file__).resolve().parent / "build_property_store.py",
)
bps = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bps)


def _square(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]


def _feat(rings_list, **attrs):
    return {
        "type": "Feature",
        "properties": attrs,
        "geometry": {"type": "Polygon", "coordinates": rings_list},
    }


X_MIN = dict(FLD_ZONE="X", ZONE_SUBTY="AREA OF MINIMAL FLOOD HAZARD",
             SFHA_TF="F", DFIRM_ID="34009C", STATIC_BFE=-9999)
X_SHADED = dict(FLD_ZONE="X", ZONE_SUBTY="0.2 PCT ANNUAL CHANCE FLOOD HAZARD",
                SFHA_TF="F", DFIRM_ID="34009C", STATIC_BFE=-9999)
AE = dict(FLD_ZONE="AE", ZONE_SUBTY=None, SFHA_TF="T",
          DFIRM_ID="34009C", STATIC_BFE=9)


def _index():
    gj = {"type": "FeatureCollection", "features": [
        _feat([_square(-75.0, 39.0, -74.0, 40.0)], **X_MIN),
        _feat([_square(-74.9, 39.1, -74.8, 39.2)], **AE),
        _feat([_square(-74.7, 39.3, -74.6, 39.4)], **X_SHADED),
    ]}
    return bps.FloodIndex(gj)


def test_point_in_ring_and_holes():
    ring = _square(0, 0, 10, 10)
    assert bps._point_in_ring(5, 5, ring) is True
    assert bps._point_in_ring(15, 5, ring) is False
    holed = [ring, _square(4, 4, 6, 6)]
    assert bps._polygon_contains(5, 5, holed) is False  # inside the hole
    assert bps._polygon_contains(2, 2, holed) is True


def test_join_zones_and_overlap_severity():
    idx = _index()
    # Covered only by the minimal-hazard X polygon.
    a = idx.at(-74.5, 39.5)
    assert a["FLD_ZONE"] == "X" and a["SFHA_TF"] == "F"
    # Inside both X and AE: the SFHA zone must win over first-row order.
    b = idx.at(-74.85, 39.15)
    assert b["FLD_ZONE"] == "AE" and b["SFHA_TF"] == "T"
    # Shaded X reads as its own zone/subtype.
    c = idx.at(-74.65, 39.35)
    assert c["FLD_ZONE"] == "X" and "0.2 PCT" in c["ZONE_SUBTY"]
    # Outside every polygon: no zone is asserted.
    assert idx.at(-73.0, 38.0) is None


def test_rank_orders_sfha_above_x_variants():
    assert bps._flood_rank(AE) > bps._flood_rank(X_SHADED)
    assert bps._flood_rank(X_SHADED) > bps._flood_rank(X_MIN)


def test_nearest_polygon_for_uncovered_points():
    idx = _index()
    # A point 0.05 deg east of the AE square (inside the big X square's
    # x-range but north of it): nearest must be a real edge distance.
    got = idx.nearest(-74.75, 39.15)
    assert got is not None
    attrs, dist_m = got
    assert attrs["FLD_ZONE"] == "AE"
    # 0.05 deg lon at lat 39.15 is ~4,320 m; the X square's north edge
    # (lat 40) is far, the big X polygon contains... the point is inside
    # the X square's bbox but the X ring spans lat 39..40 — the point at
    # 39.15 IS inside the X polygon, so nearest is the AE square to its
    # west at ~4.3 km.
    assert 3_500 < dist_m < 5_200
    # Beyond the search cap: nothing is asserted.
    assert idx.nearest(-74.75, 39.15, max_m=1_000) is None
    # A point far outside every polygon and outside the cap: None.
    assert idx.nearest(-70.0, 35.0) is None
