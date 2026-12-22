"""press_driver.py — Server-side ASP.NET WebForms driver for Cape May County PRESS.

Retrieves public property record fields that are absent from the free NJ
MOD-IV feed (owner of record, mailing address, living area sq ft, year
built, lot description/acreage, assessment history, and recorded deed
references including book/page, date, price, grantor, and grantee) from
Cape May County PRESS (https://press.capemaycountynj.gov/PRODPRESS).

Design rules:
  * Polite client: one parcel per lookup, configurable inter-request delay,
    aggressive disk cache under sidecar/data/press_cache/. No bulk scraping.
  * Injectable transport: every network call goes through a `fetch`
    callable `(url, data=None, referer=None) -> (status, final_url, html)`
    so offline tests replay recorded PRESS HTML with zero network.
  * Per-field availability: every parsed field is `{value, available}`.
    A field PRESS does not return is marked `available: False` with
    `value: None`. Never invent, guess, or backfill from another source.
  * Failure honesty: unreachable server, HTTP 403/5xx, broken WebForms
    flow, or parcel not found always return an explicit status
    (`unavailable` / `not_found` / `invalid_pin`) with a plain reason —
    never an unhandled exception and never fabricated data.

Env:
  PRESS_CACHE_DIR       disk cache directory
                        (default: sidecar/data/press_cache)
  PRESS_CACHE_TTL_DAYS  cache freshness window in days (default: 30)
"""
from __future__ import annotations

import html as html_lib
import http.cookiejar
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Callable

PRESS_BASE_URL = "https://press.capemaycountynj.gov/PRODPRESS/"
PRESS_INDEX_URL = PRESS_BASE_URL + "index.aspx"
PRESS_SEARCH_URL = PRESS_BASE_URL + "GoogleWithUC/Default.aspx"
PRESS_COMPUTER_DATA_URL = (
    PRESS_BASE_URL + "GoogleWithUC/ShowComputerData.aspx?tab=2&cqName=&s=&ty=&bk=&pg="
)
PRESS_RECORD_URL = (
    PRESS_BASE_URL + "GoogleWithUC/ShowRecord.aspx?tab=1&cqName=&s=&ty=&bk=&pg="
)

SOURCE_NAME = "Cape May County PRESS"
SOURCE_URL = PRESS_INDEX_URL

DEFAULT_REQUEST_DELAY_S = 0.35
DEFAULT_TIMEOUT_S = 20.0
DEFAULT_CACHE_TTL_DAYS = int(os.environ.get("PRESS_CACHE_TTL_DAYS", "30") or "30")

_CACHE_DIR = Path(
    os.environ.get(
        "PRESS_CACHE_DIR",
        str(Path(__file__).resolve().parents[1] / "data" / "press_cache"),
    )
)

# Cape May County NJ MOD-IV 4-digit municipality codes -> exact PRESS
# ddlMunicp <option> values (verified live against Default.aspx).
MUN_CODE_TO_PRESS: dict[str, str] = {
    "0501": "Avalon",
    "0502": "Cape May",
    "0503": "Cape May Point",
    "0504": "Dennis",
    "0505": "Lower Township",
    "0506": "Middle Township",
    "0507": "North Wildwood",
    "0508": "Ocean City",
    "0509": "Sea Isle City",
    "0510": "Stone Harbor",
    "0511": "Upper Township",
    "0512": "West Cape May",
    "0513": "West Wildwood",
    "0514": "Wildwood",
    "0515": "Wildwood Crest",
    "0516": "Woodbine",
}

# Full browser header set required by PRESS (server returns HTTP 403
# without browser-like headers).
BROWSER_HEADERS: dict[str, str] = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": (
        "text/html,application/xhtml+xml,application/xml;q=0.9,"
        "image/avif,image/webp,*/*;q=0.8"
    ),
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "identity",
}

FIELD_NAMES = (
    "owner_name",
    "mailing_address",
    "property_location",
    "living_area_sqft",
    "year_built",
    "lot_acres",
    "lot_desc",
    "building_desc",
    "property_class",
    "zone",
    "assessment",
    "deeds",
)

# Fetch callable type: (url, data=None, referer=None) -> (status_code, final_url, html_body)
FetchFn = Callable[[str, dict[str, str] | None, str | None], tuple[int, str, str]]


def _field(value: Any) -> dict[str, Any]:
    """Explicit per-field availability wrapper."""
    if value is None:
        return {"value": None, "available": False}
    if isinstance(value, str) and not value.strip():
        return {"value": None, "available": False}
    if isinstance(value, (list, dict)) and not value:
        return {"value": None, "available": False}
    return {"value": value, "available": True}


def empty_fields() -> dict[str, dict[str, Any]]:
    return {name: {"value": None, "available": False} for name in FIELD_NAMES}


def _clean_text(raw: str | None) -> str:
    if not raw:
        return ""
    s = html_lib.unescape(raw).replace("\xa0", " ")
    return re.sub(r"\s+", " ", s).strip()


def _clean_parties(raw: str | None) -> str | None:
    s = _clean_text(raw)
    if not s:
        return None
    parts = [p.strip() for p in s.split(";") if p.strip()]
    return "; ".join(parts) if parts else None


def _parse_int(raw: str | None) -> int | None:
    s = _clean_text(raw)
    if not s:
        return None
    s = re.sub(r"[$,\s]", "", s)
    if not s:
        return None
    try:
        val = int(s)
        return val
    except ValueError:
        try:
            fval = float(s)
            return int(round(fval)) if fval.is_integer() else None
        except ValueError:
            return None


def _parse_money(raw: str | None) -> int | float | None:
    s = _clean_text(raw)
    if not s:
        return None
    m = re.search(r"-?\$?\s*([\d,]+(?:\.\d{1,2})?)", s)
    if not m:
        return None
    num_s = m.group(1).replace(",", "")
    try:
        if "." in num_s:
            fval = float(num_s)
            return int(fval) if fval.is_integer() else fval
        return int(num_s)
    except ValueError:
        return None


def _parse_us_date(raw: str | None) -> str | None:
    """'10/17/2019' or '7/6/2022' -> '2019-10-17' / '2022-07-06'."""
    s = _clean_text(raw)
    if not s or s.startswith("00/00"):
        return None
    m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
    if not m:
        return None
    mm, dd, yyyy = int(m.group(1)), int(m.group(2)), int(m.group(3))
    try:
        return datetime(yyyy, mm, dd).date().isoformat()
    except ValueError:
        return None


def _parse_book_page(raw: str | None) -> tuple[str | None, str | None]:
    """'D -3882/596' or 'D -3882\\596' -> ('3882', '596')."""
    s = _clean_text(raw)
    if not s:
        return None, None
    m = re.search(r"(?:[A-Za-z]\s*-\s*)?([0-9A-Za-z]+)\s*[/\\]\s*([0-9A-Za-z]+)", s)
    if not m:
        return None, None
    return m.group(1).strip(), m.group(2).strip()


def _parse_land_imp_tot(raw: str | None) -> tuple[int | float | None, int | float | None, int | float | None]:
    """'$95,000/$239,600/$334,600' -> (95000, 239600, 334600)."""
    s = _clean_text(raw)
    if not s or "/" not in s:
        return None, None, None
    parts = s.split("/")
    if len(parts) < 3:
        return None, None, None
    return _parse_money(parts[0]), _parse_money(parts[1]), _parse_money(parts[2])


_ACRES_RE = re.compile(r"(?:^|\b)(\d*\.?\d+)\s*AC(?:RES?)?(?:\b|$)", re.IGNORECASE)


def _parse_press_acres(acreage_raw: str | None, land_desc_raw: str | None) -> float | None:
    """Parse lot acreage strictly from PRESS fields (never estimate from dims)."""
    a = _clean_text(acreage_raw)
    if a:
        try:
            val = float(a.replace(",", ""))
            if val > 0:
                return round(val, 4)
        except ValueError:
            pass
    ld = _clean_text(land_desc_raw)
    if ld:
        m = _ACRES_RE.search(ld)
        if m:
            try:
                val = float(m.group(1))
                if val > 0:
                    return round(val, 4)
            except ValueError:
                pass
    return None


def _norm_block_lot_token(token: str | None) -> str:
    """Normalize a block or lot string for comparison ('0094' -> '94', '6.00' -> '6')."""
    s = _clean_text(token).upper()
    if not s:
        return ""
    if re.fullmatch(r"\d+(?:\.\d+)?", s):
        if "." in s:
            whole, frac = s.split(".", 1)
            whole = whole.lstrip("0") or "0"
            frac = frac.rstrip("0")
            return f"{whole}.{frac}" if frac else whole
        return s.lstrip("0") or "0"
    return s


def parse_pin(pin: str) -> dict[str, Any] | None:
    """Decode PAMS_PIN ('0504_94_6' or '0508_100_1_C0001') into PRESS search keys."""
    parts = [p.strip() for p in str(pin or "").strip().split("_")]
    if len(parts) < 3 or not parts[0] or not parts[1] or not parts[2]:
        return None
    mun_code = parts[0]
    municipality = MUN_CODE_TO_PRESS.get(mun_code)
    block = _norm_block_lot_token(parts[1]) or parts[1]
    lot = _norm_block_lot_token(parts[2]) or parts[2]
    qualifier = "_".join(parts[3:]).strip() if len(parts) >= 4 else ""
    return {
        "pin": str(pin).strip(),
        "mun_code": mun_code,
        "municipality": municipality,
        "block": block,
        "lot": lot,
        "qualifier": qualifier,
    }


# --- HTML parsers (stdlib html.parser, zero third-party deps) --------------


class _HiddenInputParser(HTMLParser):
    """Extract all <input type="hidden"> name/value pairs from a WebForms page."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.hidden: dict[str, str] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() != "input":
            return
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if attr_map.get("type", "").lower() == "hidden" and attr_map.get("name"):
            self.hidden[attr_map["name"]] = attr_map.get("value", "")


class _SpanByIdParser(HTMLParser):
    """Extract text inside `<span id="...">` elements (e.g., ShowMod4.aspx)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.spans: dict[str, str] = {}
        self._stack: list[str | None] = []
        self._buf: dict[str, list[str]] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() != "span":
            return
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        sid = attr_map.get("id") or None
        self._stack.append(sid)
        if sid:
            self._buf.setdefault(sid, [])

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() != "span" or not self._stack:
            return
        sid = self._stack.pop()
        if sid and sid in self._buf:
            self.spans[sid] = _clean_text("".join(self._buf[sid]))

    def handle_data(self, data: str) -> None:
        for sid in self._stack:
            if sid:
                self._buf[sid].append(data)


class _TableByIdParser(HTMLParser):
    """Extract rows, cells, and input names from a specific `<table id="...">`."""

    def __init__(self, target_id: str) -> None:
        super().__init__(convert_charrefs=True)
        self.target_id = target_id
        self.found = False
        self.rows: list[dict[str, Any]] = []
        self._depth = 0
        self._in_row = False
        self._in_cell = False
        self._cell_is_header = False
        self._cur_cells: list[str] = []
        self._cur_is_header = False
        self._cur_inputs: list[dict[str, str]] = []
        self._cur_text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if t == "table":
            if self._depth == 0 and attr_map.get("id") == self.target_id:
                self.found = True
                self._depth = 1
            elif self._depth > 0:
                self._depth += 1
            return
        if self._depth != 1:
            return
        if t == "tr":
            self._in_row = True
            self._cur_cells = []
            self._cur_is_header = False
            self._cur_inputs = []
        elif t in ("td", "th") and self._in_row:
            self._in_cell = True
            self._cell_is_header = t == "th"
            if self._cell_is_header:
                self._cur_is_header = True
            self._cur_text = []
        elif t == "input" and self._in_row:
            self._cur_inputs.append(attr_map)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "table" and self._depth > 0:
            self._depth -= 1
            return
        if self._depth != 1:
            return
        if t in ("td", "th") and self._in_cell:
            self._cur_cells.append(_clean_text("".join(self._cur_text)))
            self._in_cell = False
            self._cur_text = []
        elif t == "tr" and self._in_row:
            self.rows.append(
                {
                    "is_header": self._cur_is_header,
                    "cells": self._cur_cells,
                    "inputs": self._cur_inputs,
                }
            )
            self._in_row = False

    def handle_data(self, data: str) -> None:
        if self._depth == 1 and self._in_cell:
            self._cur_text.append(data)


def extract_hidden_fields(html: str) -> dict[str, str]:
    p = _HiddenInputParser()
    p.feed(html or "")
    return p.hidden


def extract_spans(html: str) -> dict[str, str]:
    p = _SpanByIdParser()
    p.feed(html or "")
    return p.spans


def extract_table_rows(html: str, table_id: str) -> tuple[bool, list[dict[str, Any]]]:
    p = _TableByIdParser(table_id)
    p.feed(html or "")
    return p.found, p.rows


def _rows_with_headers(rows: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Convert a GridView table's header + data rows into list of {header: value}."""
    if not rows:
        return []
    header_row = next((r for r in rows if r["is_header"]), None)
    if header_row is None:
        return []
    headers = header_row["cells"]
    out: list[dict[str, str]] = []
    for r in rows:
        if r["is_header"]:
            continue
        cells = r["cells"]
        if not cells:
            continue
        item: dict[str, str] = {}
        for i, h in enumerate(headers):
            if h and i < len(cells):
                item[h] = cells[i]
        if item:
            out.append(item)
    return out


# --- Page-specific parsers -------------------------------------------------


def parse_index_search_url(html: str, base_url: str = PRESS_INDEX_URL) -> str:
    """Resolve the search page URL from index.aspx's btnSearch onclick handler."""
    m = re.search(r"location\.replace\(\s*['\"]([^'\"]+)['\"]\s*\)", html or "", re.I)
    if m:
        return urllib.parse.urljoin(base_url, m.group(1))
    return PRESS_SEARCH_URL


def parse_not_found_message(html: str) -> str | None:
    spans = extract_spans(html)
    msg = spans.get("ctl00_ContentPlaceHolder1_lblErrMsg")
    if msg:
        return msg
    if re.search(r"No matching property record found", html or "", re.I):
        return "No matching property record found in PRESS"
    return None


def parse_display_results(html: str) -> list[dict[str, Any]]:
    """Parse DisplayResult.aspx multi-match grid (`ctl00_ContentPlaceHolder1_gvAddrs`)."""
    found, rows = extract_table_rows(html, "ctl00_ContentPlaceHolder1_gvAddrs")
    if not found:
        return []
    out: list[dict[str, Any]] = []
    for r in rows:
        if r["is_header"]:
            continue
        cells = r["cells"]
        if len(cells) < 6:
            continue
        chk = next(
            (
                inp.get("name")
                for inp in r["inputs"]
                if inp.get("type", "").lower() == "checkbox" and inp.get("name")
            ),
            None,
        )
        if not chk:
            continue
        out.append(
            {
                "checkbox": chk,
                "address": cells[1],
                "owner": cells[2],
                "block": cells[3],
                "lot": cells[4],
                "qualifier": cells[5],
            }
        )
    return out


def select_matching_result(
    results: list[dict[str, Any]],
    block: str,
    lot: str,
    qualifier: str = "",
) -> dict[str, Any] | None:
    """Pick the unique row matching normalized (block, lot, qualifier)."""
    nb = _norm_block_lot_token(block)
    nl = _norm_block_lot_token(lot)
    nq = _clean_text(qualifier).upper()
    matches = [
        r
        for r in results
        if _norm_block_lot_token(r.get("block")) == nb
        and _norm_block_lot_token(r.get("lot")) == nl
        and _clean_text(r.get("qualifier")).upper() == nq
    ]
    if len(matches) == 1:
        return matches[0]
    return None


def parse_property_dtls(html: str) -> dict[str, Any]:
    """Parse PRESS `PropertyDtls.aspx` summary tables."""
    found_prim, prim_rows = extract_table_rows(
        html, "ctl00_ContentPlaceHolder1_PrimPropInfo_gvDtls"
    )
    prim_list = _rows_with_headers(prim_rows) if found_prim else []
    primary = prim_list[0] if prim_list else {}

    _, sale_rows = extract_table_rows(
        html, "ctl00_ContentPlaceHolder1_UcSaleInfo_gvSaleDtls"
    )
    sales: list[dict[str, Any]] = []
    for row in _rows_with_headers(sale_rows):
        book = _clean_text(row.get("Book")) or None
        page = _clean_text(row.get("Page")) or None
        sales.append(
            {
                "sale_date": _parse_us_date(row.get("Sale Date")),
                "price": _parse_money(row.get("Sale Price")),
                "recorded_date": _parse_us_date(row.get("Recorded")),
                "book": book,
                "page": page,
            }
        )

    _, tax_rows = extract_table_rows(
        html, "ctl00_ContentPlaceHolder1_UcTaxInfo_gvDtlsMap"
    )
    tax_history: list[dict[str, Any]] = []
    for row in _rows_with_headers(tax_rows):
        yr = _parse_int(row.get("Year"))
        land, imp, tot = _parse_land_imp_tot(row.get("Land/Imp/Tot"))
        assessed = _parse_money(row.get("Assessed"))
        if yr is None and assessed is None and tot is None:
            continue
        tax_history.append(
            {
                "year": yr,
                "owner": _clean_text(row.get("Owner")) or None,
                "land": land,
                "improvements": imp,
                "total": tot,
                "assessed": assessed,
            }
        )

    _, rec_rows = extract_table_rows(
        html, "ctl00_ContentPlaceHolder1_RecordInfo_gvRecordInfo"
    )
    records: list[dict[str, Any]] = []
    for row in _rows_with_headers(rec_rows):
        book, page = _parse_book_page(row.get("Book/Page"))
        records.append(
            {
                "type": _clean_text(row.get("Description")) or None,
                "instrument_number": _clean_text(row.get("Inst. Num")) or None,
                "book": book,
                "page": page,
                "recorded_date": _parse_us_date(row.get("Recorded")),
            }
        )

    return {
        "has_primary": bool(primary),
        "primary": primary,
        "sales": sales,
        "tax_history": tax_history,
        "records": records,
    }


def parse_mod4_url(computer_data_html: str, base_url: str = PRESS_COMPUTER_DATA_URL) -> str | None:
    """Extract `ShowMod4.aspx?p=<pid>` from ShowComputerData.aspx."""
    m = re.search(r"loadImginRightFrame\(\s*['\"]([^'\"]*ShowMod4\.aspx[^'\"]*)['\"]\s*\)", computer_data_html or "", re.I)
    if not m:
        return None
    return urllib.parse.urljoin(base_url, m.group(1))


def parse_show_mod4(html: str) -> dict[str, Any]:
    """Parse PRESS `ShowMod4.aspx` spans and tax-list history table (`gvwMod4`)."""
    spans = extract_spans(html)
    street = spans.get("spnStreet") or ""
    city_state = spans.get("spnCityState") or ""
    if street and city_state:
        mailing = f"{street}, {city_state}"
    elif street or city_state:
        mailing = street or city_state
    else:
        mailing = None

    _, hist_rows = extract_table_rows(html, "gvwMod4")
    tax_history: list[dict[str, Any]] = []
    for row in _rows_with_headers(hist_rows):
        yr = _parse_int(row.get("Year"))
        land, imp, tot = _parse_land_imp_tot(row.get("Land/Imp/Tot"))
        exemption = _parse_money(row.get("Exemption"))
        assessed = _parse_money(row.get("Assessed"))
        if yr is None and assessed is None and tot is None:
            continue
        tax_history.append(
            {
                "year": yr,
                "owner_info": _clean_text(row.get("Owner Info")) or None,
                "land": land,
                "improvements": imp,
                "total": tot,
                "exemption": exemption,
                "assessed": assessed,
            }
        )

    sqft = _parse_int(spans.get("spnSQFt"))
    yr_built = _parse_int(spans.get("spnYrBlt"))

    return {
        "owner_name": spans.get("spnOwner") or None,
        "property_location": spans.get("spnPropLoc") or None,
        "mailing_address": mailing,
        "living_area_sqft": sqft if sqft and sqft > 0 else None,
        "year_built": yr_built if yr_built and yr_built > 0 else None,
        "lot_desc": spans.get("spnLandDesc") or None,
        "lot_acres": _parse_press_acres(spans.get("spnAcreage"), spans.get("spnLandDesc")),
        "building_desc": spans.get("spnBldgDesc") or None,
        "property_class": spans.get("spnClass") or None,
        "zone": spans.get("spnZone") or None,
        "tax_updated": _parse_us_date(spans.get("spnUpdated")),
        "tax_history": tax_history,
    }


def parse_show_record(html: str) -> dict[str, Any] | None:
    """Parse PRESS `ShowRecord.aspx` Instrument Information (`IndexDtls_gvwIndex`)."""
    found, rows = extract_table_rows(html, "IndexDtls_gvwIndex")
    if not found or not rows:
        return None
    kv: dict[str, str] = {}
    for r in rows:
        cells = r["cells"]
        if len(cells) >= 2 and cells[0]:
            kv[cells[0]] = cells[1]
    if not kv:
        return None
    book, page = _parse_book_page(kv.get("Book/Page"))
    inst_num = _clean_text(kv.get("Inst. Number")) or None
    rec_type = _clean_text(kv.get("Type")) or None
    rec_date = _parse_us_date(kv.get("Date"))
    grantor = _clean_parties(kv.get("Direct Party"))
    grantee = _clean_parties(kv.get("InDirect Party"))
    if not any((book, page, inst_num, grantor, grantee)):
        return None
    return {
        "type": rec_type,
        "instrument_number": inst_num,
        "book": book,
        "page": page,
        "recorded_date": rec_date,
        "grantor": grantor,
        "grantee": grantee,
    }


def _merge_deeds(
    sales: list[dict[str, Any]],
    records: list[dict[str, Any]],
    instrument: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """Combine PRESS sales rows, recorded instrument rows, and ShowRecord details."""
    merged: list[dict[str, Any]] = []
    by_bp: dict[tuple[str, str], dict[str, Any]] = {}
    by_inst: dict[str, dict[str, Any]] = {}

    def _register(entry: dict[str, Any]) -> None:
        if entry.get("book") and entry.get("page"):
            by_bp[(entry["book"], entry["page"])] = entry
        if entry.get("instrument_number"):
            by_inst[entry["instrument_number"]] = entry

    for s in sales:
        if not any((s.get("book"), s.get("page"), s.get("sale_date"), s.get("price"))):
            continue
        entry = {
            "book": s.get("book"),
            "page": s.get("page"),
            "instrument_number": None,
            "type": None,
            "sale_date": s.get("sale_date"),
            "recorded_date": s.get("recorded_date"),
            "price": s.get("price"),
            "grantor": None,
            "grantee": None,
        }
        merged.append(entry)
        _register(entry)

    for rec in records:
        bp = (rec["book"], rec["page"]) if rec.get("book") and rec.get("page") else None
        existing = by_bp.get(bp) if bp else None
        if existing is None and rec.get("instrument_number"):
            existing = by_inst.get(rec["instrument_number"])
        if existing is not None:
            if not existing.get("instrument_number") and rec.get("instrument_number"):
                existing["instrument_number"] = rec["instrument_number"]
            if not existing.get("type") and rec.get("type"):
                existing["type"] = rec["type"]
            if not existing.get("recorded_date") and rec.get("recorded_date"):
                existing["recorded_date"] = rec["recorded_date"]
            _register(existing)
        elif any((rec.get("book"), rec.get("page"), rec.get("instrument_number"))):
            entry = {
                "book": rec.get("book"),
                "page": rec.get("page"),
                "instrument_number": rec.get("instrument_number"),
                "type": rec.get("type"),
                "sale_date": None,
                "recorded_date": rec.get("recorded_date"),
                "price": None,
                "grantor": None,
                "grantee": None,
            }
            merged.append(entry)
            _register(entry)

    if instrument:
        bp = (
            (instrument["book"], instrument["page"])
            if instrument.get("book") and instrument.get("page")
            else None
        )
        existing = None
        if instrument.get("instrument_number"):
            existing = by_inst.get(instrument["instrument_number"])
        if existing is None and bp:
            existing = by_bp.get(bp)
        if existing is not None:
            for k in ("book", "page", "instrument_number", "type", "recorded_date", "grantor", "grantee"):
                if not existing.get(k) and instrument.get(k):
                    existing[k] = instrument[k]
        else:
            merged.insert(
                0,
                {
                    "book": instrument.get("book"),
                    "page": instrument.get("page"),
                    "instrument_number": instrument.get("instrument_number"),
                    "type": instrument.get("type"),
                    "sale_date": None,
                    "recorded_date": instrument.get("recorded_date"),
                    "price": None,
                    "grantor": instrument.get("grantor"),
                    "grantee": instrument.get("grantee"),
                },
            )

    return merged


def _build_assessment(
    mod4_history: list[dict[str, Any]],
    summary_history: list[dict[str, Any]],
) -> dict[str, Any] | None:
    history = mod4_history if mod4_history else summary_history
    if not history:
        return None
    latest = history[0]
    return {
        "year": latest.get("year"),
        "land": latest.get("land"),
        "improvements": latest.get("improvements"),
        "total": latest.get("total"),
        "assessed": latest.get("assessed"),
        "exemption": latest.get("exemption"),
        "history": history,
    }


def _assemble_fields(
    dtls: dict[str, Any],
    mod4: dict[str, Any] | None,
    instrument: dict[str, Any] | None,
) -> dict[str, dict[str, Any]]:
    primary = dtls.get("primary") or {}
    mod4 = mod4 or {}

    owner_name = mod4.get("owner_name") or _clean_text(primary.get("Owner Name")) or None
    prop_loc = mod4.get("property_location") or _clean_text(primary.get("Property Location")) or None
    mailing_address = mod4.get("mailing_address") or None

    sqft = mod4.get("living_area_sqft")
    if sqft is None:
        raw_sqft = _parse_int(primary.get("Square Feet"))
        sqft = raw_sqft if raw_sqft and raw_sqft > 0 else None

    yr_built = mod4.get("year_built")
    if yr_built is None:
        raw_yr = _parse_int(primary.get("Year Built"))
        yr_built = raw_yr if raw_yr and raw_yr > 0 else None

    assessment = _build_assessment(
        mod4.get("tax_history") or [],
        dtls.get("tax_history") or [],
    )
    deeds = _merge_deeds(
        dtls.get("sales") or [],
        dtls.get("records") or [],
        instrument,
    )

    return {
        "owner_name": _field(owner_name),
        "mailing_address": _field(mailing_address),
        "property_location": _field(prop_loc),
        "living_area_sqft": _field(sqft),
        "year_built": _field(yr_built),
        "lot_acres": _field(mod4.get("lot_acres")),
        "lot_desc": _field(mod4.get("lot_desc")),
        "building_desc": _field(mod4.get("building_desc")),
        "property_class": _field(mod4.get("property_class")),
        "zone": _field(mod4.get("zone")),
        "assessment": _field(assessment),
        "deeds": _field(deeds if deeds else None),
    }


# --- Default urllib session transport --------------------------------------


class _PressHttpSession:
    """Cookie-carrying urllib session with browser headers PRESS expects."""

    def __init__(self, timeout_s: float = DEFAULT_TIMEOUT_S) -> None:
        self._timeout_s = timeout_s
        self._cj = http.cookiejar.CookieJar()
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self._cj)
        )

    def __call__(
        self,
        url: str,
        data: dict[str, str] | None = None,
        referer: str | None = None,
    ) -> tuple[int, str, str]:
        headers = dict(BROWSER_HEADERS)
        if referer:
            headers["Referer"] = referer
        encoded: bytes | None = None
        if data is not None:
            encoded = urllib.parse.urlencode(data).encode("utf-8")
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            parsed = urllib.parse.urlsplit(url)
            headers["Origin"] = f"{parsed.scheme}://{parsed.netloc}"
        req = urllib.request.Request(url, data=encoded, headers=headers)
        try:
            with self._opener.open(req, timeout=self._timeout_s) as resp:
                body = resp.read().decode("utf-8", errors="replace")
                return int(resp.status), str(resp.geturl()), body
        except urllib.error.HTTPError as exc:
            body = ""
            try:
                body = exc.read().decode("utf-8", errors="replace")
            except Exception:
                pass
            return int(exc.code), str(exc.geturl() or url), body


# --- Disk cache ------------------------------------------------------------


def cache_dir_path(cache_dir: Path | None = None) -> Path:
    return Path(cache_dir) if cache_dir is not None else _CACHE_DIR


def _safe_cache_file(pin: str, cache_dir: Path) -> Path:
    safe = re.sub(r"[^0-9A-Za-z._-]", "_", str(pin).strip())
    if not safe or safe in (".", ".."):
        safe = "invalid"
    return cache_dir / f"{safe}.json"


def read_cache(
    pin: str,
    *,
    cache_dir: Path | None = None,
    max_age_days: int | None = DEFAULT_CACHE_TTL_DAYS,
    now: datetime | None = None,
) -> dict[str, Any] | None:
    """Load a cached PRESS result if present and within TTL."""
    cdir = cache_dir_path(cache_dir)
    path = _safe_cache_file(pin, cdir)
    if not path.is_file():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(payload, dict) or payload.get("status") != "ok":
        return None
    fetched_at_s = payload.get("fetched_at")
    if max_age_days is not None and fetched_at_s:
        try:
            fetched_dt = datetime.fromisoformat(fetched_at_s.replace("Z", "+00:00"))
            ref_now = now or datetime.now(timezone.utc)
            if ref_now.tzinfo is None:
                ref_now = ref_now.replace(tzinfo=timezone.utc)
            if fetched_dt.tzinfo is None:
                fetched_dt = fetched_dt.replace(tzinfo=timezone.utc)
            if ref_now - fetched_dt > timedelta(days=max_age_days):
                return None
        except Exception:
            return None
    result = dict(payload)
    result["cached"] = True
    return result


def write_cache(
    pin: str,
    payload: dict[str, Any],
    *,
    cache_dir: Path | None = None,
) -> Path | None:
    """Persist a successful PRESS lookup atomically under sidecar/data/."""
    if payload.get("status") != "ok":
        return None
    cdir = cache_dir_path(cache_dir)
    try:
        cdir.mkdir(parents=True, exist_ok=True)
        dest = _safe_cache_file(pin, cdir)
        tmp = dest.with_suffix(".json.tmp")
        to_store = {
            "pin": payload.get("pin", pin),
            "status": "ok",
            "source": payload.get("source", SOURCE_NAME),
            "source_url": payload.get("source_url", SOURCE_URL),
            "fetched_at": payload.get("fetched_at"),
            "fetched_date": payload.get("fetched_date"),
            "fields": payload.get("fields"),
        }
        tmp.write_text(json.dumps(to_store, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, dest)
        return dest
    except Exception:
        return None


# --- Main driver entry point -----------------------------------------------


def _unavailable(
    pin: str,
    reason: str,
    *,
    status: str = "unavailable",
    fetched_at: str | None = None,
    fetched_date: str | None = None,
) -> dict[str, Any]:
    return {
        "pin": str(pin or "").strip(),
        "status": status,
        "source": SOURCE_NAME,
        "source_url": SOURCE_URL,
        "cached": False,
        "fetched_at": fetched_at,
        "fetched_date": fetched_date,
        "reason": reason,
        "fields": empty_fields(),
    }


def lookup(
    pin: str,
    *,
    fetch: FetchFn | None = None,
    cache_dir: Path | None = None,
    use_cache: bool = True,
    cache_only: bool = False,
    max_age_days: int | None = DEFAULT_CACHE_TTL_DAYS,
    delay_s: float | None = None,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Look up ONE parcel in Cape May County PRESS (cache-first).

    Never raises on network, HTTP, or HTML parse failures — always returns a
    structured result dict with explicit `status`, `reason` (on failure),
    and per-field `{value, available}` entries.
    """
    parsed_pin = parse_pin(pin)
    if parsed_pin is None:
        return _unavailable(
            pin,
            "Invalid PAMS_PIN format (expected <mun_code>_<block>_<lot>)",
            status="invalid_pin",
        )
    if not parsed_pin["municipality"]:
        return _unavailable(
            pin,
            f"Unsupported municipality code {parsed_pin['mun_code']!r} (not a Cape May County PRESS municipality)",
            status="invalid_pin",
        )

    if use_cache:
        cached = read_cache(
            parsed_pin["pin"],
            cache_dir=cache_dir,
            max_age_days=max_age_days,
            now=now,
        )
        if cached is not None:
            return cached

    if cache_only:
        return _unavailable(
            parsed_pin["pin"],
            "Not in local PRESS cache (live lookup disabled for this call)",
            status="unavailable",
        )

    ref_now = now or datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)
    fetched_at = ref_now.isoformat().replace("+00:00", "Z")
    fetched_date = ref_now.date().isoformat()

    # Default polite delay for live network calls; zero delay for injected offline transports.
    pause = (
        delay_s
        if delay_s is not None
        else (0.0 if fetch is not None else DEFAULT_REQUEST_DELAY_S)
    )
    transport: FetchFn = fetch if fetch is not None else _PressHttpSession(timeout_s=timeout_s)

    def _sleep() -> None:
        if pause > 0:
            time.sleep(pause)

    try:
        # Step 1: GET index.aspx to establish ASP.NET session cookies.
        st1, u1, b1 = transport(PRESS_INDEX_URL, None, None)
        if st1 != 200:
            return _unavailable(
                parsed_pin["pin"],
                f"PRESS landing page returned HTTP {st1}",
                fetched_at=fetched_at,
                fetched_date=fetched_date,
            )
        if "__VIEWSTATE" not in b1 and "GoogleWithUC" not in b1:
            return _unavailable(
                parsed_pin["pin"],
                "PRESS landing page did not contain expected WebForms markup",
                fetched_at=fetched_at,
                fetched_date=fetched_date,
            )
        search_url = parse_index_search_url(b1, u1 or PRESS_INDEX_URL)

        # Step 2: GET GoogleWithUC/Default.aspx to obtain fresh ViewState & EventValidation.
        _sleep()
        st2, u2, b2 = transport(search_url, None, u1 or PRESS_INDEX_URL)
        if st2 != 200:
            return _unavailable(
                parsed_pin["pin"],
                f"PRESS search page returned HTTP {st2}",
                fetched_at=fetched_at,
                fetched_date=fetched_date,
            )
        hidden = extract_hidden_fields(b2)
        if "__VIEWSTATE" not in hidden:
            return _unavailable(
                parsed_pin["pin"],
                "PRESS search page missing __VIEWSTATE token",
                fetched_at=fetched_at,
                fetched_date=fetched_date,
            )

        # Step 3: POST municipality + block/lot/qualifier search (Tab 2).
        form = dict(hidden)
        form.update(
            {
                "ctl00$ContentPlaceHolder1$ddlMunicp2": "--Select--",
                "ctl00$ContentPlaceHolder1$txtOwnerName": "",
                "ctl00$ContentPlaceHolder1$ddlMunicp1": "--Select--",
                "ctl00$ContentPlaceHolder1$txtAddress": "",
                "ctl00$ContentPlaceHolder1$ddlMunicp": parsed_pin["municipality"],
                "ctl00$ContentPlaceHolder1$txtBlock": parsed_pin["block"],
                "ctl00$ContentPlaceHolder1$txtLot": parsed_pin["lot"],
                "ctl00$ContentPlaceHolder1$txtQual": parsed_pin["qualifier"],
                "ctl00$ContentPlaceHolder1$btnSearch": "Submit",
                "hidCurrTab": "2",
            }
        )
        _sleep()
        st3, u3, b3 = transport(u2 or search_url, form, u2 or search_url)
        if st3 != 200:
            return _unavailable(
                parsed_pin["pin"],
                f"PRESS search postback returned HTTP {st3}",
                fetched_at=fetched_at,
                fetched_date=fetched_date,
            )

        # Handle not-found on Default.aspx.
        not_found_msg = parse_not_found_message(b3)
        if not_found_msg:
            return _unavailable(
                parsed_pin["pin"],
                not_found_msg,
                status="not_found",
                fetched_at=fetched_at,
                fetched_date=fetched_date,
            )

        # Handle multi-hit DisplayResult.aspx grid if PRESS returned >1 candidate.
        detail_url, detail_html = u3, b3
        if "DisplayResult.aspx" in (u3 or "") or "ctl00_ContentPlaceHolder1_gvAddrs" in b3:
            candidates = parse_display_results(b3)
            picked = select_matching_result(
                candidates,
                parsed_pin["block"],
                parsed_pin["lot"],
                parsed_pin["qualifier"],
            )
            if picked is None:
                return _unavailable(
                    parsed_pin["pin"],
                    f"PRESS returned {len(candidates)} candidate rows with no exact block/lot/qualifier match",
                    status="not_found",
                    fetched_at=fetched_at,
                    fetched_date=fetched_date,
                )
            pick_form = extract_hidden_fields(b3)
            if "__VIEWSTATE" not in pick_form:
                return _unavailable(
                    parsed_pin["pin"],
                    "PRESS result grid missing __VIEWSTATE token",
                    fetched_at=fetched_at,
                    fetched_date=fetched_date,
                )
            pick_form[picked["checkbox"]] = "on"
            pick_form["ctl00$ContentPlaceHolder1$btnSubmit"] = "View Selected"
            _sleep()
            st3b, u3b, b3b = transport(u3, pick_form, u3)
            if st3b != 200:
                return _unavailable(
                    parsed_pin["pin"],
                    f"PRESS result selection returned HTTP {st3b}",
                    fetched_at=fetched_at,
                    fetched_date=fetched_date,
                )
            detail_url, detail_html = u3b, b3b

        dtls = parse_property_dtls(detail_html)
        if not dtls["has_primary"]:
            return _unavailable(
                parsed_pin["pin"],
                "PRESS response did not contain a property detail summary table",
                fetched_at=fetched_at,
                fetched_date=fetched_date,
            )

        # Step 4: GET ShowComputerData.aspx -> ShowMod4.aspx for mailing address,
        # lot description/acreage, building desc, zone, and full tax history.
        # Secondary tabs degrade gracefully: if a sub-request fails, we still
        # keep all fields from PropertyDtls.aspx and mark only missing ones unavailable.
        mod4_parsed: dict[str, Any] | None = None
        try:
            _sleep()
            st_cd, u_cd, b_cd = transport(PRESS_COMPUTER_DATA_URL, None, detail_url)
            if st_cd == 200:
                mod4_url = parse_mod4_url(b_cd, u_cd or PRESS_COMPUTER_DATA_URL)
                if mod4_url:
                    _sleep()
                    st_m4, _, b_m4 = transport(mod4_url, None, u_cd or PRESS_COMPUTER_DATA_URL)
                    if st_m4 == 200:
                        mod4_parsed = parse_show_mod4(b_m4)
        except Exception:
            mod4_parsed = None

        # Step 5: GET ShowRecord.aspx for recorded deed grantor/grantee details.
        instrument_parsed: dict[str, Any] | None = None
        try:
            _sleep()
            st_sr, _, b_sr = transport(PRESS_RECORD_URL, None, detail_url)
            if st_sr == 200:
                instrument_parsed = parse_show_record(b_sr)
        except Exception:
            instrument_parsed = None

        fields = _assemble_fields(dtls, mod4_parsed, instrument_parsed)
        result: dict[str, Any] = {
            "pin": parsed_pin["pin"],
            "status": "ok",
            "source": SOURCE_NAME,
            "source_url": SOURCE_URL,
            "cached": False,
            "fetched_at": fetched_at,
            "fetched_date": fetched_date,
            "fields": fields,
        }
        if use_cache:
            write_cache(parsed_pin["pin"], result, cache_dir=cache_dir)
        return result
    except Exception as exc:
        return _unavailable(
            parsed_pin["pin"],
            f"PRESS lookup failed: {exc}",
            fetched_at=fetched_at,
            fetched_date=fetched_date,
        )


def format_enrichment_section(raw: dict[str, Any]) -> dict[str, Any]:
    """Shape a PRESS driver lookup result into property_report's `enrichment` section."""
    status = raw.get("status") or "unavailable"
    source = raw.get("source") or SOURCE_NAME
    fetched_date = raw.get("fetched_date")
    fetched_at = raw.get("fetched_at")
    cached = bool(raw.get("cached"))
    fields = raw.get("fields") or empty_fields()

    if status == "ok":
        return {
            "status": "cached" if cached else "live",
            "available": True,
            "source": source,
            "source_url": raw.get("source_url") or SOURCE_URL,
            "fetched_at": fetched_at,
            "fetched_date": fetched_date,
            "cached": cached,
            "fields": fields,
            "note": (
                f"Enriched from {source} (fetched {fetched_date or 'unknown date'}). "
                "Fields not returned by PRESS are explicitly marked unavailable."
            ),
        }

    reason = raw.get("reason") or "PRESS enrichment unavailable"
    if status == "not_found":
        label = (
            f"{source} enrichment: parcel not found in PRESS — "
            "no supplemental fields are asserted here."
        )
    else:
        label = (
            f"{source} enrichment unavailable ({reason}) — "
            "the rest of the Property File report is unaffected and no "
            "supplemental fields are fabricated."
        )
    return {
        "status": status,
        "available": False,
        "source": source,
        "source_url": raw.get("source_url") or SOURCE_URL,
        "fetched_at": fetched_at,
        "fetched_date": fetched_date,
        "cached": False,
        "reason": reason,
        "label": label,
        "fields": fields,
    }
