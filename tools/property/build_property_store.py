#!/usr/bin/env python3
"""Build sidecar/data/property_store.sqlite for Cape Dispatch property reports.

Reads (local, public/keyless sources only):
  - MOD-IV attributes parquet (17 fields only — see property-file/SOURCES.md)
  - Parcel polygon GeoJSON pages (PAMS_PIN + Polygon geometry)
  - Land Watch rasters: land_character_2025.tif (int16 class),
    change_2017_2025.tif (float32, -1 nodata), legend.json, hotspots JSON.
  - OPTIONAL: an NFHL S_FLD_HAZ_AR extract for the county (GeoJSON whose
    feature properties carry FLD_ZONE, ZONE_SUBTY, SFHA_TF, DFIRM_ID,
    STATIC_BFE). When given (--nfhl-geojson), each parcel's FEMA flood
    zone is baked into the store by point-in-polygon at the parcel
    centroid, so a served report never depends on a live call to
    hazards.fema.gov succeeding at request time (that dependency failed
    in production: flood rendered "unavailable" while every other
    section was fine). Produce the extract from the NFHL ArcGIS service
    (layer 28, county envelope, outFields=*, f=geojson, paginated) or
    from the FEMA county FGDB (DFIRM 34009C) exported to GeoJSON.
    hazards.fema.gov is reachable from Legion; the build sandbox may not
    reach it — build the store where the extract can be downloaded.
    When several polygons cover a centroid, the most severe zone wins
    (same ranking as app/property_report.py's live path). Without the
    extract the flood columns stay NULL and reports fall back to the
    live pull, then to the honest label.

Per parcel: centroid (polygon area centroid), land class + 2017-2025 change
sampled at the centroid, nearest Land Watch hotspot (haversine km + its
mean_change).

Out-of-window parcels: the Land Watch grid is UTM x 491320-534690
(lon about -75.1001..-74.5971). Parcels east of -74.5971W (e.g. northern
Ocean City, incl. 346 Seabright Rd) are OUTSIDE the grid. They get NULL
land_class / land_change / hotspot fields — never a clamped or nearest
value, never a crash. The report layer renders the honest label for them.

Run with the cape-embeddings venv (pandas + rasterio + pyproj):
  ~/workspace/cape-embeddings/build-venv/bin/python \
    tools/property/build_property_store.py [--out sidecar/data/property_store.sqlite]

Paths default to William's local cape-embeddings tree; override with flags.
Uses sqlite3 stdlib for writing.
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import sqlite3
from pathlib import Path

HOME = Path.home()
DEFAULT_PARQUET = HOME / "workspace/cape-embeddings/layers/devpressure/modiv_attributes.parquet"
DEFAULT_GEOJSON_GLOB = str(
    HOME / "workspace/cape-embeddings/neighborhood/output/parcel_parts_cape_may/*.geojson"
)
DEFAULT_LANDWATCH = HOME / "workspace/cape-embeddings/landwatch/county"
DEFAULT_OUT = Path(__file__).resolve().parents[2] / "sidecar" / "data" / "property_store.sqlite"

SCHEMA = """
CREATE TABLE parcels (
  pin TEXT PRIMARY KEY,
  mun_name TEXT, county TEXT, prop_class TEXT, prop_use TEXT,
  calc_acre REAL, yr_constr REAL,
  land_val REAL, imprvt_val REAL, net_value REAL,
  sale_price REAL, deed_date TEXT, sales_code TEXT,
  land_desc TEXT, bldg_desc TEXT, dwell REAL, prop_loc TEXT,
  lat REAL, lon REAL,
  land_class INTEGER, land_class_name TEXT,
  land_change REAL,
  hotspot_distance_km REAL, hotspot_mean_change REAL,
  in_landwatch_window INTEGER NOT NULL DEFAULT 0,
  flood_zone TEXT, flood_zone_subtype TEXT, flood_sfha INTEGER,
  flood_dfirm_id TEXT, flood_static_bfe REAL,
  flood_nearest_zone TEXT, flood_nearest_subtype TEXT,
  flood_nearest_sfha INTEGER, flood_nearest_m REAL
);
CREATE INDEX idx_parcels_prop_loc ON parcels(prop_loc);
CREATE INDEX idx_parcels_mun ON parcels(mun_name);
CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT);
"""


def _ring_centroid(ring):
    """Shoelace area centroid of one ring; falls back to vertex mean."""
    area2 = cx = cy = 0.0
    n = len(ring)
    for i in range(n - 1):
        x0, y0 = ring[i][0], ring[i][1]
        x1, y1 = ring[i + 1][0], ring[i + 1][1]
        cross = x0 * y1 - x1 * y0
        area2 += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if abs(area2) < 1e-12:
        pts = ring[:-1] or ring
        return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
    return (cx / (3 * area2), cy / (3 * area2))


def _ring_area(ring):
    a = 0.0
    for i in range(len(ring) - 1):
        a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1]
    return abs(a / 2)


def geometry_centroid(geom):
    """Centroid (lon, lat) of a Polygon/MultiPolygon: largest part wins."""
    if not geom:
        return None
    gtype = geom.get("type")
    coords = geom.get("coordinates") or []
    if gtype == "Polygon":
        polys = [coords]
    elif gtype == "MultiPolygon":
        polys = coords
    else:
        return None
    best, best_area = None, -1.0
    for poly in polys:
        if not poly:
            continue
        area = _ring_area(poly[0])
        if area > best_area:
            best_area, best = area, poly[0]
    if best is None:
        return None
    lon, lat = _ring_centroid(best)
    return (lon, lat)


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def _point_in_ring(lon, lat, ring):
    """Ray-casting point-in-ring. Ring is [[lon, lat], ...]."""
    inside = False
    n = len(ring)
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if (yi > lat) != (yj > lat):
            x_at = (xj - xi) * (lat - yi) / (yj - yi) + xi
            if lon < x_at:
                inside = not inside
        j = i
    return inside


def _polygon_contains(lon, lat, rings):
    """rings = [outer, hole, ...] of one polygon part."""
    if not rings or not _point_in_ring(lon, lat, rings[0]):
        return False
    return not any(_point_in_ring(lon, lat, hole) for hole in rings[1:])


def _flood_rank(attrs):
    """Mirror of app/property_report.py's severity ranking: most severe
    applicable zone wins when NFHL polygons overlap at a point."""
    zone = (attrs.get("FLD_ZONE") or "").strip().upper()
    subty = (attrs.get("ZONE_SUBTY") or "").upper()
    zone_rank = {
        "VE": 60, "AE": 50, "A": 40, "AO": 35, "AH": 35, "A99": 30,
        "AR": 30, "V": 55, "X": 10, "D": 5, "OPEN WATER": 0,
    }.get(zone, 20)
    if zone == "X" and "0.2 PCT" in subty:
        zone_rank = 15
    return (1 if attrs.get("SFHA_TF") == "T" else 0, zone_rank)


class FloodIndex:
    """Grid-indexed NFHL polygons for centroid point-in-polygon joins.

    Two indexes over the same parts: a coarse part grid for at(), and
    a finer segment grid for nearest() — nearest-by-part re-scanned
    whole polygons (the county X polygon has ~35k vertices) for every
    uncovered parcel and did not finish a county build; the segment
    grid bounds the work by local edge density instead.
    """

    CELL = 0.05  # degrees (~5 km) — a parcel centroid checks one cell
    SEG_CELL = 0.01  # degrees (~1 km) — segment buckets for nearest()

    def __init__(self, geojson):
        self.parts = []  # (bbox, [rings per part], attrs)
        self.grid = {}
        self.segments = []  # (ax, ay, bx, by, attrs)
        self.seg_grid = {}
        for feat in geojson.get("features", []):
            geom = feat.get("geometry") or {}
            attrs = feat.get("properties") or {}
            gtype = geom.get("type")
            coords = geom.get("coordinates") or []
            polys = [coords] if gtype == "Polygon" else coords if gtype == "MultiPolygon" else []
            for rings in polys:
                if not rings or not rings[0]:
                    continue
                xs = [p[0] for p in rings[0]]
                ys = [p[1] for p in rings[0]]
                bbox = (min(xs), min(ys), max(xs), max(ys))
                idx = len(self.parts)
                self.parts.append((bbox, rings, attrs))
                cx0 = int(bbox[0] // self.CELL)
                cx1 = int(bbox[2] // self.CELL)
                cy0 = int(bbox[1] // self.CELL)
                cy1 = int(bbox[3] // self.CELL)
                for cx in range(cx0, cx1 + 1):
                    for cy in range(cy0, cy1 + 1):
                        self.grid.setdefault((cx, cy), []).append(idx)
                for ring in rings:
                    for i in range(len(ring) - 1):
                        ax, ay = ring[i][0], ring[i][1]
                        bx, by = ring[i + 1][0], ring[i + 1][1]
                        sidx = len(self.segments)
                        self.segments.append((ax, ay, bx, by, attrs))
                        scx0 = int(min(ax, bx) // self.SEG_CELL)
                        scx1 = int(max(ax, bx) // self.SEG_CELL)
                        scy0 = int(min(ay, by) // self.SEG_CELL)
                        scy1 = int(max(ay, by) // self.SEG_CELL)
                        for scx in range(scx0, scx1 + 1):
                            for scy in range(scy0, scy1 + 1):
                                self.seg_grid.setdefault((scx, scy), []).append(sidx)

    def at(self, lon, lat):
        """NFHL attributes of the most severe polygon at the point, or None."""
        cell = (int(lon // self.CELL), int(lat // self.CELL))
        best, best_rank = None, None
        for idx in self.grid.get(cell, []):
            bbox, rings, attrs = self.parts[idx]
            if not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
                continue
            if not _polygon_contains(lon, lat, rings):
                continue
            rank = _flood_rank(attrs)
            if best_rank is None or rank > best_rank:
                best, best_rank = attrs, rank
        return best

    def nearest(self, lon, lat, max_m=5000.0):
        """(attrs, distance_m) of the closest NFHL polygon, or None.

        For parcels the NFHL does not cover at all \u2014 its polygons
        genuinely do not tile every land point (verified live Dec 16,
        2026: mainland Lower Township point queries return zero
        features). The report shows this as context, never as the
        parcel's zone. Distance is point-to-polygon-edge in metres.

        Expands square rings of segment-grid cells outward from the
        point and stops once every unvisited segment is provably
        farther than the best distance found (or beyond max_m).
        """
        kx = 111_320.0 * max(0.2, abs(math.cos(math.radians(lat))))
        ky = 111_320.0
        px, py = lon * kx, lat * ky
        cell_m = self.SEG_CELL * min(kx, ky)
        max_ring = int(max_m / cell_m) + 2
        ccx, ccy = int(lon // self.SEG_CELL), int(lat // self.SEG_CELL)
        seen = set()
        best, best_d = None, None
        for r in range(0, max_ring + 1):
            if best_d is not None and (r - 1) * cell_m > best_d:
                break
            if best_d is not None and r * cell_m > max_m:
                break
            for cx in range(ccx - r, ccx + r + 1):
                for cy in range(ccy - r, ccy + r + 1):
                    if r and max(abs(cx - ccx), abs(cy - ccy)) != r:
                        continue
                    for sidx in self.seg_grid.get((cx, cy), []):
                        if sidx in seen:
                            continue
                        seen.add(sidx)
                        ax, ay, bx, by, attrs = self.segments[sidx]
                        d = _seg_dist(px, py, ax * kx, ay * ky, bx * kx, by * ky)
                        if best_d is None or d < best_d:
                            best, best_d = attrs, d
        if best is None or best_d is None or best_d > max_m:
            return None
        return best, round(best_d)


def _seg_dist(px, py, ax, ay, bx, by):
    """Point-to-segment distance in the caller's (already scaled) units."""
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return ((px - ax) ** 2 + (py - ay) ** 2) ** 0.5
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    cx, cy = ax + t * dx, ay + t * dy
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5


def main() -> int:
    ap = argparse.ArgumentParser(prog="build_property_store")
    ap.add_argument("--parquet", default=str(DEFAULT_PARQUET))
    ap.add_argument("--geojson-glob", default=DEFAULT_GEOJSON_GLOB)
    ap.add_argument("--landwatch-dir", default=str(DEFAULT_LANDWATCH))
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--nfhl-geojson", default=None,
                    help="NFHL S_FLD_HAZ_AR county extract (GeoJSON); flood zones are baked in when given")
    ap.add_argument("--nfhl-vintage", default=None,
                    help="label for the NFHL extract (e.g. its DFIRM/effective date), stored in store_meta")
    args = ap.parse_args()

    import pandas as pd
    import rasterio
    from rasterio.warp import transform as warp_transform

    df = pd.read_parquet(args.parquet)
    print(f"parquet: {len(df)} rows, fields={list(df.columns)}")

    centroids: dict[str, tuple[float, float]] = {}
    for path in sorted(glob.glob(args.geojson_glob)):
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        for feat in data.get("features", []):
            pin = (feat.get("properties") or {}).get("PAMS_PIN")
            c = geometry_centroid(feat.get("geometry"))
            if pin and c:
                centroids[pin] = c
    print(f"centroids: {len(centroids)} parcels")

    lw = Path(args.landwatch_dir)
    legend_raw = json.loads((lw / "legend.json").read_text(encoding="utf-8"))
    legend = {int(k): v[0] for k, v in legend_raw.items()}
    hotspots = json.loads((lw / "hotspots_2017_2025.json").read_text(encoding="utf-8")).get("hotspots", [])

    flood_index = None
    if args.nfhl_geojson:
        nfhl = json.loads(Path(args.nfhl_geojson).read_text(encoding="utf-8"))
        flood_index = FloodIndex(nfhl)
        print(f"nfhl: {len(flood_index.parts)} flood polygons indexed")
    else:
        print("nfhl: no --nfhl-geojson given; flood columns stay NULL "
              "(reports fall back to the live NFHL pull, then the honest label)")

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        out.unlink()
    con = sqlite3.connect(str(out))
    con.executescript(SCHEMA)

    def clean(v):
        if v is None:
            return None
        try:
            if isinstance(v, float) and math.isnan(v):
                return None
        except TypeError:
            pass
        return v

    rows = []
    outside = 0
    flood_covered = 0
    flood_nearest_count = 0
    with rasterio.open(lw / "land_character_2025.tif") as class_src, rasterio.open(
        lw / "change_2017_2025.tif"
    ) as change_src:
        bounds = class_src.bounds  # EPSG:32618 window
        for rec in df.to_dict("records"):
            pin = rec["PAMS_PIN"]
            c = centroids.get(pin)
            lat = lon = None
            land_class = land_name = land_change = None
            hs_dist = hs_mean = None
            in_window = 0
            if c:
                lon, lat = c
                xs, ys = warp_transform("EPSG:4326", "EPSG:32618", [lon], [lat])
                x, y = xs[0], ys[0]
                # Explicit window check — out-of-window is NULL, never clamped.
                if bounds.left <= x <= bounds.right and bounds.bottom <= y <= bounds.top:
                    in_window = 1
                    cv = list(class_src.sample([(x, y)]))[0][0]
                    if int(cv) != -1:
                        land_class = int(cv)
                        land_name = legend.get(land_class)
                    chv = float(list(change_src.sample([(x, y)]))[0][0])
                    if chv != -1.0 and not math.isnan(chv):
                        land_change = round(chv, 4)
                    best_d, best_m = None, None
                    for h in hotspots:
                        d = haversine_km(lat, lon, h["centroid_lat"], h["centroid_lon"])
                        if best_d is None or d < best_d:
                            best_d, best_m = d, h.get("mean_change")
                    if best_d is not None:
                        hs_dist, hs_mean = round(best_d, 2), best_m
                else:
                    outside += 1
            flood_zone = flood_subty = flood_dfirm = None
            flood_sfha = flood_bfe = None
            flood_n_zone = flood_n_subty = None
            flood_n_sfha = flood_n_m = None
            if c and flood_index is not None:
                fa = flood_index.at(c[0], c[1])
                if fa:
                    flood_zone = fa.get("FLD_ZONE")
                    flood_subty = fa.get("ZONE_SUBTY")
                    flood_sfha = 1 if fa.get("SFHA_TF") == "T" else 0
                    flood_dfirm = fa.get("DFIRM_ID")
                    bfe = fa.get("STATIC_BFE")
                    flood_bfe = None if bfe in (None, -9999, -9999.0) else bfe
                    flood_covered += 1
                else:
                    near = flood_index.nearest(c[0], c[1])
                    if near:
                        n_attrs, flood_n_m = near
                        flood_n_zone = n_attrs.get("FLD_ZONE")
                        flood_n_subty = n_attrs.get("ZONE_SUBTY")
                        flood_n_sfha = 1 if n_attrs.get("SFHA_TF") == "T" else 0
                        flood_nearest_count += 1
            rows.append(
                (
                    pin, clean(rec.get("MUN_NAME")), clean(rec.get("COUNTY")),
                    clean(rec.get("PROP_CLASS")), clean(rec.get("PROP_USE")),
                    clean(rec.get("CALC_ACRE")), clean(rec.get("YR_CONSTR")),
                    clean(rec.get("LAND_VAL")), clean(rec.get("IMPRVT_VAL")),
                    clean(rec.get("NET_VALUE")), clean(rec.get("SALE_PRICE")),
                    clean(rec.get("DEED_DATE")), clean(rec.get("SALES_CODE")),
                    clean(rec.get("LAND_DESC")), clean(rec.get("BLDG_DESC")),
                    clean(rec.get("DWELL")), clean(rec.get("PROP_LOC")),
                    lat, lon, land_class, land_name, land_change,
                    hs_dist, hs_mean, in_window,
                    flood_zone, flood_subty, flood_sfha, flood_dfirm, flood_bfe,
                    flood_n_zone, flood_n_subty, flood_n_sfha, flood_n_m,
                )
            )
    con.executemany(
        "INSERT OR REPLACE INTO parcels VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    if args.nfhl_vintage:
        con.execute(
            "INSERT OR REPLACE INTO store_meta VALUES ('nfhl_vintage', ?)",
            (args.nfhl_vintage,),
        )
    con.commit()
    n = con.execute("SELECT COUNT(*) FROM parcels").fetchone()[0]
    con.close()
    size = out.stat().st_size
    print(f"wrote {out}: {n} parcels, {outside} outside Land Watch window, "
          f"{flood_covered} with a baked flood zone, "
          f"{flood_nearest_count} with a baked nearest zone (NFHL no-polygon), "
          f"{size} bytes ({size/1e6:.2f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
