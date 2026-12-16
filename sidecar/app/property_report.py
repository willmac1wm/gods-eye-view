"""property_report.py — Cape Dispatch Property File reports (sidecar).

One address in, one closing/insurance-style report model out, built ONLY
from the local property store (tools/property/build_property_store.py):
NJ MOD-IV attributes (17 fields), parcel-polygon centroids, and Land
Watch satellite samples. The honesty register is
~/workspace/cape-embeddings/property-file/SOURCES.md — every field NOT in
the local extract renders its honest label there, never a fabricated value:

  * The MOD-IV extract has NO owner name, NO mailing address, NO deed
    book/page and NO last-year tax billed. Those are labelled, not filled.
  * Land Watch grid ends at 74.597W: parcels east of it (northern Ocean
    City) get NULL land fields + the outside-grid label, never a clamped
    or nearest value.
  * Registry: the designed line + standing labels only. NO counts were
    ever run (the NJSP registry is an interactive search, not a bulk
    feed), so no counts appear anywhere in the payload.

Live pulls (keyless, public): USGS EPQS elevation. Each degrades to its
honest label on any failure — never an error, never a fabricated value.

Flood zone (FEMA NFHL S_FLD_HAZ_AR) is served STORED-FIRST: the store
builder bakes the zone in at build time from a local NFHL extract
(--nfhl-geojson), because a report must not depend on a live call to
hazards.fema.gov succeeding at request time (that dependency failed in
production: reports rendered "flood zone unavailable" while every other
section was fine). When the store carries no zone for a parcel, the live
NFHL point query is the fallback; when both are absent the honest label
renders. When several NFHL polygons cover the point (overlaps happen at
panel/zone boundaries), the most severe zone wins — never first-row
order.

Env:
  PROPERTY_STORE_FILE  store path (default: sidecar/data/property_store.sqlite)
"""
from __future__ import annotations

import json
import math
import os
import re
import sqlite3
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path
from typing import Any

_STORE_FILE = Path(
    os.environ.get(
        "PROPERTY_STORE_FILE",
        str(Path(__file__).resolve().parents[1] / "data" / "property_store.sqlite"),
    )
)

CHANGE_CAVEAT = (
    "the 2024\u21922025 step is inflated ~6\u00d7 by a Google model change "
    "(v2.1); earlier years are clean."
)
OUTSIDE_GRID_LABEL = (
    "Land character: outside the Land Watch satellite grid "
    "(grid ends at 74.597\u00b0W)"
)

# Honest labels per SOURCES.md — verbatim in substance.
HONEST = {
    "owner_name": "Owner name: County Clerk land record (not in free state feed)",
    "deed_book_page": (
        "Deed book/page: not in local extract \u2014 County Clerk land record. "
        "Deed date IS shown from the MOD-IV record."
    ),
    "mailing_address": (
        "Mailing address: not in local extract \u2014 occupancy not computed "
        "(no mailing address in the local MOD-IV extract)"
    ),
    "absentee": (
        "Owner-occupied vs absentee: not computed \u2014 mailing address is "
        "not in the local extract"
    ),
    "tax_billed": (
        "Tax billed: not in local extract \u2014 the assessment shown is the "
        "current MOD-IV roll; last-year tax billed is not in the extract"
    ),
    "zoning": "Zoning: confirm with town zoning officer \u2014 no parcel-level zoning feed",
    "permits": (
        "Permits: SDL Portal / town construction office \u2014 account-gated, "
        "not pulled (no public bulk feed)"
    ),
    "violations_liens": (
        "Violations / liens: no public feed \u2014 a municipal lien search is "
        "ordered at closing"
    ),
    "living_area": "Living area: assessor property record card (PRC) \u2014 not in free feed",
    "sewer_septic": (
        "Sewer/septic: service-area screening not in local extract \u2014 "
        "confirm connection with township / CMCMUA"
    ),
    "flood_zone_unavailable": (
        "Flood zone: FEMA NFHL live pull unavailable \u2014 check the FEMA "
        "flood map for this address; no zone is asserted here"
    ),
    "elevation_unavailable": (
        "Ground elevation: USGS EPQS live pull unavailable \u2014 not asserted"
    ),
}

REGISTRY_LABELS = [
    "NJ does not publish Tier 1 registrants \u2014 'none listed' means none published, not none present.",
    "Registry addresses are maintained by the state and can lag a move.",
    "Absence from the registry is not a guarantee of safety.",
    (
        "Registry information may not be used to threaten, intimidate or "
        "harass registrants or their families, or to commit any crime "
        "against them \u2014 misuse can be a criminal offence."
    ),
]

EVENT_HISTORY_LABEL = (
    "No storm/fire events keyed to this parcel in the sources built to "
    "date. Event history is built from news-cited / public-record sources "
    "only."
)

SALES_CODE_NOTES = {
    "Z": (
        "Sales code Z: MOD-IV code Z sales include non-arm's-length / "
        "estate transfers \u2014 do not read the price as market value "
        "without the code shown."
    ),
}

# A recorded consideration of $100 or less is never a market price: it is
# a nominal transfer (family, estate, corrective deed, $1 conveyance).
# MOD-IV carries plenty of them whose sales code is blank or arm's-length
# coded, so the price itself is the reliable signal. 15,315 parcels in
# the Dec 2026 store have sale_price <= $1 with a non-Z code and rendered
# a bare "$1 last sale" headline with no caveat before this rule.
NOMINAL_PRICE_MAX = 100.0
NOMINAL_NOTE = (
    "Nominal consideration: a recorded price of $100 or less is a "
    "non-market transfer (family / estate / corrective deed), not a "
    "market sale price."
)


def store_path() -> Path:
    return _STORE_FILE


def store_available() -> bool:
    return _STORE_FILE.exists()


def _not_configured() -> dict[str, Any]:
    return {
        "ok": False,
        "configured": False,
        "state": "waiting_on_store",
        "note": (
            "Property store not built yet \u2014 run "
            "tools/property/build_property_store.py. No report is faked "
            "without the store."
        ),
    }


def _open() -> sqlite3.Connection:
    con = sqlite3.connect(f"file:{_STORE_FILE}?mode=ro", uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    return con


def parse_block_lot(pin: str) -> dict[str, Any]:
    """PAMS_PIN '0504_94_6' -> municipality code 0504, block 94, lot 6."""
    parts = str(pin or "").split("_")
    if len(parts) >= 3:
        return {"mun_code": parts[0], "block": parts[1], "lot": "_".join(parts[2:])}
    return {"mun_code": None, "block": None, "lot": None}


def decode_deed_date(raw: str | None) -> str | None:
    """MOD-IV DEED_DATE is a YYMMDD string ('191017' -> '2019-10-17')."""
    if not raw or len(str(raw)) != 6 or not str(raw).isdigit():
        return None
    yy, mm, dd = int(raw[0:2]), int(raw[2:4]), int(raw[4:6])
    year = 2000 + yy if yy <= 69 else 1900 + yy
    try:
        return date(year, mm, dd).isoformat()
    except ValueError:
        return None


def tenure_years(deed_iso: str | None, today: date | None = None) -> float | None:
    if not deed_iso:
        return None
    try:
        d = date.fromisoformat(deed_iso)
    except ValueError:
        return None
    days = ((today or date.today()) - d).days
    return round(days / 365.25, 1) if days >= 0 else None


# --- Address normalization -------------------------------------------------
# The store's PROP_LOC is street-only ("8 MERGANSER COURT", "4 MOORE RD"):
# no town, state or ZIP, and suffixes are inconsistent in the source data
# (COURT spelled out on one street, RD abbreviated on the next). People type
# full postal addresses ("8 merganser ct north cape may nj 08204"), so the
# raw substring match missed them. The parser below strips ZIP/state/place
# names and canonicalizes suffixes on BOTH sides before comparing.

_SUFFIX_CANON = {
    "COURT": "CT", "CT": "CT", "CRT": "CT",
    "ROAD": "RD", "RD": "RD",
    "AVENUE": "AVE", "AVE": "AVE", "AV": "AVE",
    "STREET": "ST", "ST": "ST",
    "LANE": "LN", "LN": "LN",
    "DRIVE": "DR", "DR": "DR",
    "CIRCLE": "CIR", "CIR": "CIR",
    "PLACE": "PL", "PL": "PL",
    "BOULEVARD": "BLVD", "BLVD": "BLVD",
    "TERRACE": "TER", "TER": "TER",
    "TRAIL": "TRL", "TRL": "TRL",
    "HIGHWAY": "HWY", "HWY": "HWY",
    "PARKWAY": "PKWY", "PKWY": "PKWY",
    "SQUARE": "SQ", "SQ": "SQ",
    "ALLEY": "ALY", "ALY": "ALY",
    "WAY": "WAY", "COVE": "COVE", "POINT": "PT", "PT": "PT",
}

_DIRECTIONALS = {"NORTH", "SOUTH", "EAST", "WEST", "N", "S", "E", "W"}

# Cape May County municipalities and postal place names people append to an
# address. Longest first so multiword names win over their parts.
_PLACE_NAMES = [
    "CAPE MAY COURT HOUSE", "CAPE MAY POINT", "NORTH CAPE MAY",
    "WEST CAPE MAY", "SEA ISLE CITY", "STONE HARBOR", "WILDWOOD CREST",
    "NORTH WILDWOOD", "WEST WILDWOOD", "OCEAN CITY", "BEESLEYS POINT",
    "BEESLEY'S POINT", "GRASSY SOUND", "AVALON MANOR", "SOUTH DENNIS",
    "CAPE MAY", "LOWER TOWNSHIP", "MIDDLE TOWNSHIP", "DENNIS TOWNSHIP",
    "UPPER TOWNSHIP", "LOWER TWP", "MIDDLE TWP", "DENNIS TWP", "UPPER TWP",
    "CORBIN CITY", "DENNISVILLE", "OCEAN VIEW", "RIO GRANDE", "DEL HAVEN",
    "GREEN CREEK", "DIAMOND BEACH", "WILDWOOD", "AVALON", "WOODBINE",
    "VILLAS", "ERMA", "BURLEIGH", "WHITESBORO", "GOSHEN", "SEAVILLE",
    "MARMORA", "PALERMO", "TUCKAHOE", "STRATHMERE", "PETERSBURG",
    "BELLEPLAIN", "ELDORA", "CLERMONT",
]

_HOUSE_RE = re.compile(r"^\d{1,6}[A-Z]?$")
_ZIP_RE = re.compile(r"\b\d{5}(?:-\d{4})?\b")


def _tokens(text: str) -> list[str]:
    return re.sub(r"[^A-Z0-9 ]", " ", (text or "").upper()).split()


def _parse_address(text: str, *, strip_places: bool) -> dict[str, Any]:
    """Split an address string into house number, street tokens, suffix.

    With strip_places (query side), ZIP, state and Cape May County place
    names are removed first — the store carries none of them.
    """
    raw = (text or "").upper()
    if strip_places:
        raw = _ZIP_RE.sub(" ", raw)
        raw = re.sub(r"[^A-Z0-9 ]", " ", raw)
        for place in _PLACE_NAMES:
            raw = re.sub(
                r"\b" + re.escape(place.replace("'", "")) + r"\b", " ", raw
            )
        raw = re.sub(r"\bNEW JERSEY\b", " ", raw)
        raw = re.sub(r"\bNJ\b", " ", raw)
        tokens = raw.split()
    else:
        tokens = _tokens(raw)
    house = None
    if tokens and _HOUSE_RE.match(tokens[0]):
        house = tokens.pop(0)
    suffix = None
    if tokens and tokens[-1] in _SUFFIX_CANON:
        suffix = _SUFFIX_CANON[tokens.pop()]
    street = [t for t in tokens if t not in _DIRECTIONALS]
    return {"house": house, "street": street, "suffix": suffix}


def _address_matches(query: dict[str, Any], stored: dict[str, Any]) -> bool:
    """Normalized query vs normalized stored address.

    House numbers must be equal when the query has one; every query street
    token must appear in the stored street (the last query token may be a
    prefix, so type-ahead partials match); suffixes must agree when both
    sides carry one.
    """
    if query["house"] is not None and query["house"] != stored["house"]:
        return False
    if not query["street"]:
        return False
    stored_street = stored["street"]
    for i, tok in enumerate(query["street"]):
        if tok in stored_street:
            continue
        if i == len(query["street"]) - 1 and any(
            s.startswith(tok) for s in stored_street
        ):
            continue
        return False
    if (
        query["suffix"] is not None
        and stored["suffix"] is not None
        and query["suffix"] != stored["suffix"]
    ):
        return False
    return True


def _stub(row: Any, **extra: Any) -> dict[str, Any]:
    stub = {
        "pin": row["pin"],
        "address": row["prop_loc"],
        "town": row["mun_name"],
        "prop_class": row["prop_class"],
        "lat": row["lat"],
        "lon": row["lon"],
    }
    stub.update(extra)
    return stub


def _geocode_address(query: str) -> tuple[float, float] | None:
    """Keyless Nominatim lookup, bounded to Cape May County.

    Returns (lat, lon) or None on any failure — the fallback degrades to
    "no match", never to an error. Tests monkeypatch this function.
    """
    params = urllib.parse.urlencode(
        {
            "q": query,
            "format": "jsonv2",
            "limit": "1",
            "countrycodes": "us",
            # left, top, right, bottom — a box around Cape May County.
            "viewbox": "-75.10,39.65,-74.35,38.85",
            "bounded": "1",
        }
    )
    req = urllib.request.Request(
        "https://nominatim.openstreetmap.org/search?" + params,
        headers={"User-Agent": "CapeMayDispatch/1.0 (+https://capemaydispatch.com)"},
    )
    try:
        with urllib.request.urlopen(req, timeout=4) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if data:
            return float(data[0]["lat"]), float(data[0]["lon"])
    except Exception:
        return None
    return None


def search(q: str, limit: int = 20) -> dict[str, Any]:
    if not store_available():
        return _not_configured()
    needle = (q or "").strip()
    if not needle:
        return {"ok": True, "count": 0, "results": []}
    limit = max(1, min(int(limit), 20))
    like = f"%{needle}%"
    # Block/lot text: '94_6', 'block 94', '94/6' all try the pin form too.
    pin_like = "%" + re.sub(r"[^0-9A-Za-z.]", "_", needle) + "%"
    with _open() as con:
        rows = con.execute(
            "SELECT pin, prop_loc, mun_name, prop_class, lat, lon FROM parcels"
            " WHERE prop_loc LIKE ? COLLATE NOCASE OR pin LIKE ? COLLATE NOCASE"
            " ORDER BY prop_loc LIMIT ?",
            (like, pin_like, limit),
        ).fetchall()
    if rows:
        return {
            "ok": True,
            "count": len(rows),
            "results": [_stub(r) for r in rows],
            "match": "address",
        }

    # Tier 2: normalized matching — full postal addresses, spelled-out or
    # abbreviated suffixes, town/state/ZIP baggage the store does not carry.
    parsed = _parse_address(needle, strip_places=True)
    if parsed["street"]:
        longest = max(parsed["street"], key=len)
        with _open() as con:
            candidates = con.execute(
                "SELECT pin, prop_loc, mun_name, prop_class, lat, lon FROM parcels"
                " WHERE prop_loc LIKE ? COLLATE NOCASE",
                (f"%{longest}%",),
            ).fetchall()
        hits = [
            r
            for r in candidates
            if _address_matches(
                parsed, _parse_address(r["prop_loc"], strip_places=False)
            )
        ]
        hits.sort(key=lambda r: r["prop_loc"])
        if hits:
            return {
                "ok": True,
                "count": len(hits[:limit]),
                "results": [_stub(r) for r in hits[:limit]],
                "match": "normalized",
            }

    # Tier 3: geocode the full address and take the nearest parcel — the
    # same honest nearest-centroid answer a map click gives, distance and
    # all. Only for full-address-shaped queries (house number + street).
    if parsed["house"] is not None and parsed["street"]:
        coords = _geocode_address(needle)
        if coords is not None:
            found = lookup_at(coords[0], coords[1], LOOKUP_AT_MAX_RADIUS_M)
            if found.get("found") and found.get("parcel"):
                parcel = found["parcel"]
                return {
                    "ok": True,
                    "count": 1,
                    "results": [
                        {
                            "pin": parcel["pin"],
                            "address": parcel["address"],
                            "town": parcel["town"],
                            "prop_class": parcel["prop_class"],
                            "lat": parcel["centroid"]["lat"],
                            "lon": parcel["centroid"]["lon"],
                            "via": "geocode",
                            "distance_m": found.get("distance_m"),
                        }
                    ],
                    "match": "geocode",
                }
    return {"ok": True, "count": 0, "results": [], "match": "none"}


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6_371_000 * math.asin(min(1.0, math.sqrt(a)))


# A map click is not a survey: the store carries parcel CENTROIDS, not
# boundaries, so a click resolves to the nearest centroid within this
# radius and the answer says exactly that (distance included). Clicks in
# the bay, on a beach or outside the county honestly find nothing.
LOOKUP_AT_DEFAULT_RADIUS_M = 250.0
LOOKUP_AT_MAX_RADIUS_M = 1000.0


def lookup_at(lat: Any, lon: Any, radius_m: Any = LOOKUP_AT_DEFAULT_RADIUS_M) -> dict[str, Any]:
    """Nearest parcel centroid to a map point, for click-a-property.

    Returns the search-stub shape plus the centroid and the click's
    distance to it, or found=False with the nearest distance when nothing
    is inside the radius — never a guess dressed as a hit.
    """
    if not store_available():
        return _not_configured()
    try:
        flat, flon = float(lat), float(lon)
        radius = float(radius_m)
    except (TypeError, ValueError):
        return {"ok": False, "error": "invalid_coordinates"}
    if not (math.isfinite(flat) and math.isfinite(flon)) or not (
        -90.0 <= flat <= 90.0 and -180.0 <= flon <= 180.0
    ):
        return {"ok": False, "error": "invalid_coordinates"}
    radius = max(10.0, min(radius, LOOKUP_AT_MAX_RADIUS_M))
    dlat = radius / 111_320.0
    dlon = radius / (111_320.0 * max(math.cos(math.radians(flat)), 0.2))
    with _open() as con:
        rows = con.execute(
            "SELECT pin, prop_loc, mun_name, prop_class, lat, lon FROM parcels"
            " WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?",
            (flat - dlat, flat + dlat, flon - dlon, flon + dlon),
        ).fetchall()
    best = None
    for r in rows:
        d = _haversine_m(flat, flon, r["lat"], r["lon"])
        if best is None or d < best[0]:
            best = (d, r)
    if best is None or best[0] > radius:
        return {
            "ok": True,
            "found": False,
            "parcel": None,
            "distance_m": round(best[0], 1) if best else None,
            "radius_m": radius,
        }
    d, r = best
    return {
        "ok": True,
        "found": True,
        "parcel": {
            "pin": r["pin"],
            "address": r["prop_loc"],
            "town": r["mun_name"],
            "prop_class": r["prop_class"],
            "centroid": {"lat": r["lat"], "lon": r["lon"]},
        },
        "distance_m": round(d, 1),
        "radius_m": radius,
    }


def _default_fetch_json(url: str) -> dict[str, Any]:
    import httpx

    with httpx.Client(timeout=10) as client:
        resp = client.get(
            url,
            headers={"User-Agent": "cape-dispatch-sidecar/1.0 (+https://capemaydispatch.com)"},
        )
        resp.raise_for_status()
        return resp.json()


def _flood_rank(attrs: dict[str, Any]) -> tuple[int, int]:
    """Severity rank for one NFHL polygon: (SFHA first, then zone rank).

    NFHL polygons can overlap at a point (panel edges, shaded/unshaded X
    splits). Picking the first returned row made the zone a coin flip;
    the most severe applicable zone is the defensible choice and matches
    how a flood cert reads overlapping determinations.
    """
    zone = (attrs.get("FLD_ZONE") or "").strip().upper()
    subty = (attrs.get("ZONE_SUBTY") or "").upper()
    zone_rank = {
        "VE": 60, "AE": 50, "A": 40, "AO": 35, "AH": 35, "A99": 30,
        "AR": 30, "V": 55, "X": 10, "D": 5, "OPEN WATER": 0,
    }.get(zone, 20)
    if zone == "X" and "0.2 PCT" in subty:
        zone_rank = 15  # shaded X outranks minimal-hazard X
    return (1 if attrs.get("SFHA_TF") == "T" else 0, zone_rank)


def _flood_from_attrs(a: dict[str, Any], status: str, source: str) -> dict[str, Any]:
    bfe = a.get("STATIC_BFE")
    return {
        "status": status,
        "source": source,
        "zone": a.get("FLD_ZONE"),
        "zone_subtype": a.get("ZONE_SUBTY"),
        "sfha": a.get("SFHA_TF") == "T",
        "dfirm_id": a.get("DFIRM_ID"),
        "static_bfe": None if bfe in (None, -9999, -9999.0) else bfe,
        "note": "Map determination for the parcel centroid \u2014 a lender flood cert and an Elevation Certificate govern the building.",
    }


def _stored_flood(r: dict[str, Any]) -> dict[str, Any] | None:
    """Flood zone baked into the store at build time, when present.

    Stores built before the NFHL bake-in have no flood columns at all;
    stores built without --nfhl-geojson have NULLs. Both fall through to
    the live pull.
    """
    if not r.get("flood_zone"):
        return None
    return _flood_from_attrs(
        {
            "FLD_ZONE": r.get("flood_zone"),
            "ZONE_SUBTY": r.get("flood_zone_subtype"),
            "SFHA_TF": "T" if r.get("flood_sfha") else "F",
            "DFIRM_ID": r.get("flood_dfirm_id"),
            "STATIC_BFE": r.get("flood_static_bfe"),
        },
        "stored",
        "FEMA NFHL (hazards.fema.gov), layer S_FLD_HAZ_AR, baked into the property store at build time",
    )


def fetch_flood(lat: float, lon: float, fetch_json=None) -> dict[str, Any]:
    """FEMA NFHL S_FLD_HAZ_AR point query. Any failure -> honest label."""
    fetch = fetch_json or _default_fetch_json
    url = (
        "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query"
        f"?geometry={lon},{lat}&geometryType=esriGeometryPoint"
        "&inSR=4326&spatialRel=esriSpatialRelIntersects"
        "&outFields=FLD_ZONE,ZONE_SUBTY,SFHA_TF,DFIRM_ID,STATIC_BFE"
        "&returnGeometry=false&f=json"
    )
    try:
        payload = fetch(url)
        feats = payload.get("features") or []
        if not feats:
            return {"status": "no_zone_found", "label": HONEST["flood_zone_unavailable"]}
        a = max(
            (f.get("attributes") or {} for f in feats),
            key=_flood_rank,
        )
        return _flood_from_attrs(
            a,
            "live",
            "FEMA NFHL (hazards.fema.gov), layer S_FLD_HAZ_AR, live point query",
        )
    except Exception:
        return {"status": "unavailable", "label": HONEST["flood_zone_unavailable"]}


def fetch_elevation(lat: float, lon: float, fetch_json=None) -> dict[str, Any]:
    """USGS EPQS elevation (feet, NAVD88). Any failure -> honest label."""
    fetch = fetch_json or _default_fetch_json
    url = (
        "https://epqs.nationalmap.gov/v1/json"
        f"?x={lon}&y={lat}&wkid=4326&units=Feet"
    )
    try:
        payload = fetch(url)
        val = payload.get("value")
        if val is None:
            return {"status": "unavailable", "label": HONEST["elevation_unavailable"]}
        return {
            "status": "live",
            "source": "USGS EPQS (1 m DEM, 3DEP)",
            "elevation_ft": round(float(val), 1),
            "note": "Ground elevation \u2260 lowest-floor elevation; only a survey / Elevation Certificate gives the floor.",
        }
    except Exception:
        return {"status": "unavailable", "label": HONEST["elevation_unavailable"]}


def report(pin: str, fetch_json=None, today: date | None = None) -> dict[str, Any] | None:
    """Full report model for one pin. None when the pin is unknown."""
    if not store_available():
        return _not_configured()
    with _open() as con:
        row = con.execute("SELECT * FROM parcels WHERE pin = ?", (pin,)).fetchone()
    if row is None:
        return None
    r = dict(row)
    deed_iso = decode_deed_date(r.get("deed_date"))
    code = r.get("sales_code")
    sale_price = r.get("sale_price")
    nominal = sale_price is not None and sale_price <= NOMINAL_PRICE_MAX
    sale_note = SALES_CODE_NOTES.get(code)
    if nominal and sale_note is None:
        sale_note = NOMINAL_NOTE
    lat, lon = r.get("lat"), r.get("lon")

    if r.get("in_landwatch_window"):
        land = {
            "in_window": True,
            "character_class": r.get("land_class_name"),
            "character_class_id": r.get("land_class"),
            "change_2017_2025": r.get("land_change"),
            "change_caveat": CHANGE_CAVEAT,
            "nearest_hotspot": (
                {
                    "distance_km": r.get("hotspot_distance_km"),
                    "mean_change": r.get("hotspot_mean_change"),
                }
                if r.get("hotspot_distance_km") is not None
                else None
            ),
        }
    else:
        land = {
            "in_window": False,
            "character_class": None,
            "change_2017_2025": None,
            "change_caveat": CHANGE_CAVEAT,
            "nearest_hotspot": None,
            "label": OUTSIDE_GRID_LABEL,
        }

    flood = _stored_flood(r)
    if flood is None:
        flood = (
            fetch_flood(lat, lon, fetch_json=fetch_json)
            if lat is not None and lon is not None
            else {"status": "unavailable", "label": HONEST["flood_zone_unavailable"]}
        )
    elevation = (
        fetch_elevation(lat, lon, fetch_json=fetch_json)
        if lat is not None and lon is not None
        else {"status": "unavailable", "label": HONEST["elevation_unavailable"]}
    )

    return {
        "ok": True,
        "pin": r["pin"],
        "address": r.get("prop_loc"),
        "town": r.get("mun_name"),
        "county": r.get("county"),
        "block_lot": parse_block_lot(r["pin"]),
        "centroid": {"lat": lat, "lon": lon},
        "disclaimer": (
            "Prepared from public records. This is not a title commitment, "
            "survey, or flood certification."
        ),
        "headline": {
            "last_sale": {
                "price": sale_price,
                "date": deed_iso,
                "sales_code": code,
                "code_note": sale_note,
                "nominal": nominal,
            },
            "assessment": {
                "land": r.get("land_val"),
                "improvements": r.get("imprvt_val"),
                "total": r.get("net_value"),
            },
            "tenure_years": tenure_years(deed_iso, today=today),
            "lot": {"acres": r.get("calc_acre"), "land_desc": r.get("land_desc")},
            "building": {
                "yr_constr": int(r["yr_constr"]) if r.get("yr_constr") else None,
                "bldg_desc": r.get("bldg_desc"),
                "dwell": int(r["dwell"]) if r.get("dwell") else None,
                "prop_class": r.get("prop_class"),
                "prop_use": r.get("prop_use"),
            },
            "land": land,
            "flood": flood,
            "elevation": elevation,
        },
        "sections": {
            "ownership": {
                "owner_name": HONEST["owner_name"],
                "deed_book_page": HONEST["deed_book_page"],
                "deed_date": deed_iso,
                "mailing_address": HONEST["mailing_address"],
                "absentee": HONEST["absentee"],
                "tenure_years": tenure_years(deed_iso, today=today),
            },
            "taxes": {
                "assessment": {
                    "land": r.get("land_val"),
                    "improvements": r.get("imprvt_val"),
                    "total": r.get("net_value"),
                },
                "tax_billed": HONEST["tax_billed"],
            },
            "building": {
                "yr_constr": int(r["yr_constr"]) if r.get("yr_constr") else None,
                "bldg_desc": r.get("bldg_desc"),
                "dwell": int(r["dwell"]) if r.get("dwell") else None,
                "prop_class": r.get("prop_class"),
                "living_area": HONEST["living_area"],
            },
            "land": land,
            "flood": flood,
            "elevation": elevation,
            "zoning": HONEST["zoning"],
            "permits": HONEST["permits"],
            "violations_liens": HONEST["violations_liens"],
            "sewer_septic": HONEST["sewer_septic"],
        },
        "honest_labels": HONEST,
        "registry": {
            "line": (
                "Registry check \u2014 NJ State Police Megan's Law registry "
                "(official registry, interactive search): check at the "
                "official registry. No counts are published here \u2014 "
                "registry counts were never run as a bulk feed."
            ),
            "official_url": "https://www.njsp.org/sex-offender-registry/",
            "labels": REGISTRY_LABELS,
        },
        "event_history": {"label": EVENT_HISTORY_LABEL},
        "still_needed": (
            "Still needed from licensed professionals / official searches: "
            "owner name + deed reference (County Clerk), municipal lien "
            "search at closing, survey, Elevation Certificate / lender "
            "flood cert, assessor PRC for living area, town zoning-officer "
            "confirmation, and SDL/town permit lookup."
        ),
        "sources": (
            "Sources: NJ MOD-IV composite via NJOGIS (local extract, 17 "
            "fields); parcel polygons (NJOGIS parcels); Land Watch "
            "satellite land-character + 2017-2025 change (local rasters); "
            "FEMA NFHL flood zone baked into the store at build time "
            "(live point query as fallback); USGS EPQS live elevation. "
            "Honesty register: property-file/SOURCES.md."
        ),
    }


def status() -> dict[str, Any]:
    if not store_available():
        return _not_configured()
    with _open() as con:
        n = con.execute("SELECT COUNT(*) FROM parcels").fetchone()[0]
        outside = con.execute(
            "SELECT COUNT(*) FROM parcels WHERE in_landwatch_window = 0 AND lat IS NOT NULL"
        ).fetchone()[0]
        cols = {d[1] for d in con.execute("PRAGMA table_info(parcels)")}
        flood_stored = (
            con.execute(
                "SELECT COUNT(*) FROM parcels WHERE flood_zone IS NOT NULL"
            ).fetchone()[0]
            if "flood_zone" in cols
            else 0
        )
    return {
        "ok": True,
        "configured": True,
        "parcels": n,
        "outside_landwatch_window": outside,
        "flood_zone_stored": flood_stored,
        "store_file": str(_STORE_FILE),
    }
