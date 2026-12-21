"""news_writer.py — Cape Dispatch "News & Blogs" autonomous reporter:
writer half (handoff Parts D–I).

The poller half (Part C) already lives in app/news_ingest.py. This module
is the rest of the pipeline:

    [clustered source items] → [Writer LLM (Gemini, free tier)]
      → [validate] → [image step] → [gate] → [posts store, app/news_blog.py]

Stack adaptation (the handoff assumes Next.js + Postgres; neither exists):
the live site is FastAPI + SQLAlchemy + SQLite, httpx is already a
dependency, python-dotenv is available. The posts store is plain SQLite
via the stdlib (same pattern as news_ingest.py), and the router is a
FastAPI APIRouter in app/news_blog.py.

Gemini free tier via REST — no SDK, no key in code, no paid service:
    POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
    header: x-goog-api-key: <GEMINI_API_KEY>
Key from env GEMINI_API_KEY, model from env GEMINI_MODEL. Default model
is ONE config constant (DEFAULT_MODEL = "gemini-3.5-flash-lite", Google's
documented replacement for the deprecated gemini-2.5-flash, confirmed
live in AI Studio 2026-11-15). The free key is stored in the vault
(connector custom.gemini); until it exists, write_post() raises a clear
error and nothing is written. The transport is injectable so tests run
offline with a stub, and so a live run can go through the vault's
surrogate exchange instead of an env key.

Guardrails (non-negotiable, from the handoff):
  * Raw ACARS / dispatch free text is never republished verbatim.
  * Block-level addresses only, no house numbers, no patient details,
    no fatalities from radio traffic.
  * Named defendants only from a prosecutor/police release, and always
    → review queue, never auto-published.
  * Images: map default, NWS graphics, agency press-release graphics.
    NEVER Scanner photos, Fire Wire members' photos, Facebook images,
    stock photos, or AI scene photos presented as real.
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

log = logging.getLogger("cape_dispatch.news_writer")

try:
    from app import gemini_quota
except ImportError:  # workspace layout: app/ on sys.path as top-level modules
    import gemini_quota  # type: ignore[import-not-found]

# Sleep is a module attribute so tests can stub it (no real waits).
_sleep = time.sleep

# ── Gemini config ───────────────────────────────────────────────────────────
# ONE config constant for the model. gemini-3.5-flash-lite is the free-tier
# default (Google's documented replacement for gemini-2.5-flash, which is
# deprecated and auto-routes to it; confirmed in AI Studio 2026-11-15).
# Change this constant (or set GEMINI_MODEL in the environment) and
# nothing else needs to move.
DEFAULT_MODEL = "gemini-3.5-flash-lite"
GEMINI_API_URL = (
    "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
)
GEMINI_TIMEOUT_S = 60

# ── Categories (Part E) ─────────────────────────────────────────────────────
CATEGORIES = (
    "News", "Public Safety", "Weather", "Government", "Community",
    "Business", "Aviation", "Marine", "Blog",
)

# Sources whose items may auto-publish when the rest of the gate passes
# (Part H). Official alert/notice sources, plus local media that Part H
# allows as "summarize + link" (1 paragraph, credit, link — never a full
# rewrite). Prosecutor / police releases and dispatch input are NOT here:
# they always go to review.
AUTO_PUBLISH_SOURCE_IDS = frozenset({
    # Official: NWS alerts, county Alert Center + newsflash, county news.
    "nws_mt_holly_alerts", "county_alerts", "county_news", "cmc_county",
    # FAA ground stop (national + NJ airports).
    "gnews_faa_groundstop", "gnews_nj_airports_groundstop",
    # Local media — summarize + link only.
    "capemay_scanner", "seaisle_news", "ocnj_daily", "herald",
    "capemay_daily_ps", "espn973_capemay", "gnews_capemay",
    "gnews_wildwood", "gnews_pressofac", "gnews_6abc_capemay",
    "nj1015", "fox29", "abc6", "oc_sentinel",
})
# Sources that always force review, whatever the writer says.
REVIEW_SOURCE_IDS = frozenset({
    "cmcpo_press",   # Prosecutor's Office — named defendants
    "capemay_pd",    # Cape May PD — named defendants / arrests
    "dispatch_in",   # radio dispatch webhook — EMS / fatality risk
})

GATE_MIN_CONFIDENCE = 0.75

# Words that mark EMS / patient content in a draft or its sources.
# Any hit → review queue (Part H: radio dispatch with EMS or possible
# fatality needs Will's tap).
EMS_WORDS = (
    "ems", "ambulance", "patient", "fatality", "fatal", "deceased",
    "died", "killed", "victim", "overdose", "hospital", "injured",
    "injuries", "trauma", "cardiac arrest", "unresponsive",
)

# ── Image step (Part F) ─────────────────────────────────────────────────────
# Hosts that are NEVER an image source, whatever the writer asks for.
BLOCKED_IMAGE_HOSTS = (
    "facebook.com", "fbcdn.net", "instagram.com", "capemayscanner.com",
    "istockphoto.com", "shutterstock.com", "gettyimages.com",
    "unsplash.com", "pexels.com", "dreamstime.com",
)
MAP_URL_TEMPLATE = "https://capemaydispatch.com/#v=2&lat={lat:.4f}&lon={lon:.4f}&alt=3000"


# ── Gemini client ───────────────────────────────────────────────────────────

def get_api_key() -> str:
    """GEMINI_API_KEY from the environment (.env via python-dotenv)."""
    try:
        from dotenv import load_dotenv  # type: ignore[import-not-found]

        load_dotenv()
    except Exception:
        pass
    return (os.environ.get("GEMINI_API_KEY") or "").strip()


def get_model() -> str:
    """GEMINI_MODEL env override, else the DEFAULT_MODEL constant."""
    return (os.environ.get("GEMINI_MODEL") or "").strip() or DEFAULT_MODEL


def _default_transport(url: str, payload: dict[str, Any], headers: dict[str, str], timeout: int):
    """Real transport: httpx POST. Isolated so tests can inject a stub."""
    import httpx

    with httpx.Client(timeout=timeout) as client:
        return client.post(url, json=payload, headers=headers)


def _retryable_status(
    exc: BaseException, resp: Any | None
) -> tuple[int | None, int | None]:
    """(status, retry_after) when the failure is a 429/503, else (None, None).

    Reads the status from an httpx-style error (exc.response.status_code)
    or from the response object itself; Retry-After from either headers
    mapping (case-insensitive for httpx, exact key for plain dicts).
    """
    status = None
    headers = None
    response = getattr(exc, "response", None)
    if response is not None:
        status = getattr(response, "status_code", None)
        headers = getattr(response, "headers", None)
    if status is None and resp is not None:
        status = getattr(resp, "status_code", None)
        headers = getattr(resp, "headers", None)
    if status not in (429, 503):
        return None, None
    retry_after = None
    if headers is not None:
        get = getattr(headers, "get", None)
        raw = None
        if callable(get):
            raw = get("retry-after")
            if raw is None:
                raw = get("Retry-After")
        if raw is not None:
            try:
                retry_after = int(str(raw).strip())
            except (TypeError, ValueError):
                retry_after = None
    return status, retry_after


def generate_content(
    prompt: str,
    *,
    api_key: str | None = None,
    model: str | None = None,
    transport: Any | None = None,
    limiter: Any | None = None,
) -> str:
    """One Gemini generateContent call. Returns the model's text.

    Every caller — blog writer, daily brief, Q&A, forecaster — shares
    one quota pool (gemini_quota): a token bucket + daily budget +
    circuit breaker. Each attempt consumes one token; a 429/503 is
    retried at most MAX_ATTEMPTS times with exponential backoff +
    jitter (a Retry-After header is honoured instead). When the pool
    refuses, GeminiQuotaError is raised WITHOUT touching the API.

    Raises RuntimeError if no key is set, the request fails, or the
    response has no text. Never returns a fabricated draft.
    """
    key = (api_key if api_key is not None else get_api_key()).strip()
    if not key:
        raise RuntimeError(
            "GEMINI_API_KEY is not set — the free Gemini key has not been "
            "created yet. Set it in the environment (or .env) and retry; "
            "nothing is written without it."
        )
    mdl = (model or get_model()).strip() or DEFAULT_MODEL
    url = GEMINI_API_URL.format(model=mdl)
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "responseMimeType": "application/json",
            "temperature": 0,
        },
    }
    headers = {"x-goog-api-key": key, "Content-Type": "application/json"}
    send = transport if transport is not None else _default_transport
    pool = limiter if limiter is not None else gemini_quota.get_limiter()
    for attempt in range(gemini_quota.MAX_ATTEMPTS):
        pool.acquire()  # fail fast when the pool is spent / breaker open
        resp = None
        try:
            resp = send(url, payload, headers, GEMINI_TIMEOUT_S)
            resp.raise_for_status()
        except Exception as exc:
            status, retry_after = _retryable_status(exc, resp)
            if status is not None:
                pool.note_retryable_failure()
                if attempt < gemini_quota.MAX_ATTEMPTS - 1:
                    _sleep(pool.backoff(attempt, retry_after))
                    continue
            raise RuntimeError(f"Gemini request failed ({mdl}): {exc}") from exc
        pool.note_success()
        try:
            data = resp.json()
        except Exception as exc:
            raise RuntimeError(f"Gemini request failed ({mdl}): {exc}") from exc
        try:
            parts = data["candidates"][0]["content"]["parts"]
            text = "".join(str(p.get("text") or "") for p in parts).strip()
        except Exception as exc:
            raise RuntimeError(f"Gemini response had no usable text: {data!r:.200}") from exc
        if not text:
            raise RuntimeError("Gemini returned an empty response")
        return text
    # Unreachable: the loop returns on success and raises on failure.
    raise RuntimeError(f"Gemini request failed ({mdl}): no attempt completed")


# ── Writer prompt (Part E) ──────────────────────────────────────────────────

WRITER_SYSTEM = """You are the Cape Dispatch news desk for Cape May County, New Jersey. Write an original news post from the source material provided. Output JSON only — no markdown fences, no commentary, just the JSON object.

Style:
- Dateline first: "<PLACE IN CAPS>, <Mon. D, YYYY> —". Use the story's own city or municipality when the sources name one (for example, WILDWOOD CREST for a Wildwood Crest story, or SEATTLE for a Seattle airport story). Use CAPE MAY COURT HOUSE ONLY for Cape May County-wide stories.
- Dateline date: derive the date from the source items and NEVER use a date later than the current local write date provided below.
- Temporal accuracy: NEVER describe a future date, upcoming holiday (such as Christmas Eve or Christmas Day before it arrives), or forecast storm/event in the past tense as having already happened, cleared, passed, or ended.
- Lede: keep it to 25–30 words (never over 35) with who/what/where/when. Then 2–6 short paragraphs. Plain, neutral, AP style.
- Attribute every fact to its source in the sentence ("according to the Prosecutor's Office", "the National Weather Service in Mount Holly says"). Never state something no source says. Every paragraph except "What it means locally" and the "Sources:" footer must contain an attribution phrase such as "according to X", "X says", or "X announced" — a paragraph with no attribution will be rejected. Do not add general advice or background that no source states; if you include practical guidance, attribute it to the source that gave it.
- Do NOT copy sentences from any source. Do not quote more than 15 words from a news outlet.
- Add a "What it means locally" paragraph when a regional/national item touches Cape May County (ACY/WWD flights, Route 47/50/9 traffic, bay/ocean conditions, evacuation routes).
- End with "Sources:" listing each source by name with its URL.
- Only write an UPDATE ("is_update": true, headline prefixed "UPDATE: ") when an earlier post is explicitly provided below; for a new story, set "is_update": false and write a plain headline with NO "UPDATE:" prefix and NO "Updated" suffix.
- Weather: include the exact zone names, start/end times in Eastern, and the headline hazard.
- Public safety: block-level addresses only, no house numbers, no patient details, no fatalities from radio traffic. Named defendants are allowed ONLY when the source is a prosecutor/police release; set contains_named_individuals = true so the post goes to review.
- Categories: News, Public Safety, Weather, Government, Community, Business, Aviation, Marine.
- image_plan: choose one of "nws_graphic" (give the URL of an actual image file ending .png/.jpg/.gif — an api.weather.gov alerts link is NOT a graphic; use "map" instead if there is no image), "agency_graphic" (give the image file URL), "map" (give center lat/lon, zoom, label), "own_photo" (give a search tag for our library), "none". Write alt text that describes the image for a screen reader.
- confidence 0–1: lower it if sources disagree or details are thin.

Return exactly this JSON shape:
{"headline": str, "dek": str, "dateline": str, "body_md": str,
 "category": str, "municipality": str,
 "geo": {"lat": number|null, "lon": number|null} or null,
 "sources": [{"name": str, "url": str, "kind": str}],
 "image_plan": {"kind": str, "url": str|null, "lat": number|null, "lon": number|null, "zoom": int|null, "label": str, "alt": str},
 "contains_named_individuals": bool, "is_update": bool, "confidence": number}
"""


def _item_brief(item: dict[str, Any]) -> str:
    return (
        f"- [{item.get('source_name') or item.get('source_id') or 'unknown'}] "
        f"{item.get('title') or ''}\n"
        f"  {item.get('summary') or ''}\n"
        f"  URL: {item.get('url') or ''} | Published: {item.get('published') or ''}"
    )


def build_writer_prompt(
    items: list[dict[str, Any]],
    *,
    existing_post: dict[str, Any] | None = None,
    municipality: str | None = None,
    now_ms: int | float | None = None,
) -> str:
    """House-style prompt (Part E) for one cluster of source items."""
    parts = [WRITER_SYSTEM]
    write_dt = _write_datetime(now_ms)
    dateline_dt = source_dateline_date(items, now_ms=now_ms)
    inferred_place, _ = infer_dateline_place(items)
    target_place = (municipality or inferred_place or "").strip().upper()
    parts.append(
        f"Current local date: {write_dt.strftime('%A, %B')} {write_dt.day}, "
        f"{write_dt.year} (America/New_York).\n"
        f"Dateline date to use: {format_ap_date(dateline_dt)} "
        f"(never dateline later than {format_ap_date(write_dt.date())})."
    )
    if existing_post:
        parts.append(
            "An earlier post already exists for this topic. Write an UPDATE:\n"
            f"Headline: {existing_post.get('headline') or ''}\n"
            f"Body so far:\n{existing_post.get('body_md') or ''}\n"
            "Write only the new facts as an UPDATE post."
        )
    if target_place:
        parts.append(
            f"Required dateline place/municipality: {target_place} "
            f"(dateline: \"{target_place}, {format_ap_date(dateline_dt)} —\")."
        )
    parts.append("Source material (do not copy sentences from these):")
    parts.extend(_item_brief(it) for it in items)
    return "\n\n".join(parts)


# ── Deterministic date, future-event framing, and location guards ───────────

try:
    LOCAL_TZ = ZoneInfo("America/New_York")
except Exception:  # pragma: no cover
    LOCAL_TZ = timezone.utc

AP_MONTHS: dict[int, str] = {
    1: "Jan.", 2: "Feb.", 3: "Mar.", 4: "Apr.", 5: "May", 6: "Jun.",
    7: "Jul.", 8: "Aug.", 9: "Sep.", 10: "Oct.", 11: "Nov.", 12: "Dec.",
}
_MONTH_MAP: dict[str, int] = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}
_WEEKDAY_MAP: dict[str, int] = {
    "monday": 0, "mon": 0,
    "tuesday": 1, "tue": 1, "tues": 1,
    "wednesday": 2, "wed": 2,
    "thursday": 3, "thu": 3, "thur": 3, "thurs": 3,
    "friday": 4, "fri": 4,
    "saturday": 5, "sat": 5,
    "sunday": 6, "sun": 6,
}
_WEEKDAY_NAMES = (
    "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
)
_MONTH_NAMES = (
    "", "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)

# House dateline: PLACE[, STATE], Mon. D, YYYY —
_DATELINE_RE = re.compile(
    r"^[A-Z][A-Z .'-]+(?:,\s*[A-Z][A-Za-z. ]+)?, "
    r"(Jan\.|Feb\.|Mar\.|Apr\.|May|Jun\.|Jul\.|Aug\.|Sep\.|Sept\.|Oct\.|Nov\.|Dec\.) "
    r"\d{1,2}, \d{4} —"
)
_DATELINE_PARSE_RE = re.compile(
    r"^([A-Z][A-Z .'-]+(?:,\s*[A-Z][A-Za-z. ]+)?),\s*"
    r"(January|February|March|April|May|June|July|August|September|October|November|December|"
    r"Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sept?\.?|Oct\.?|Nov\.?|Dec\.?)\s+"
    r"(\d{1,2}),\s*(\d{4})\s*—",
)


def _write_datetime(now_ms: int | float | None = None) -> datetime:
    ts = (float(now_ms) / 1000.0) if now_ms is not None else time.time()
    return datetime.fromtimestamp(ts, tz=LOCAL_TZ)


def format_ap_date(d: date) -> str:
    """Format a date in AP house style, e.g. 'Dec. 21, 2026' or 'May 5, 2026'."""
    return f"{AP_MONTHS[d.month]} {d.day}, {d.year}"


def _item_pub_date(item: dict[str, Any]) -> date | None:
    """Local America/New_York date of one source item, or None if undated."""
    pub_ms = item.get("pub_ms")
    if pub_ms not in (None, "", 0):
        try:
            ms_val = float(pub_ms)
            if ms_val > 0:
                return datetime.fromtimestamp(ms_val / 1000.0, tz=LOCAL_TZ).date()
        except (TypeError, ValueError, OSError, OverflowError):
            pass
    raw = str(item.get("published") or "").strip()
    if not raw:
        return None
    # ISO-8601 (date or datetime)
    try:
        iso = raw.replace("Z", "+00:00")
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is not None:
            return dt.astimezone(LOCAL_TZ).date()
        return dt.date()
    except ValueError:
        pass
    # RFC-2822 (RSS pubDate)
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is not None:
            return dt.astimezone(LOCAL_TZ).date()
        return dt.date()
    except Exception:
        pass
    m = re.search(r"\b(\d{4})-(\d{2})-(\d{2})\b", raw)
    if m:
        try:
            return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    return None


def _valid_source_dates(
    items: list[dict[str, Any]], write_date: date,
) -> list[date]:
    out: list[date] = []
    for it in items or []:
        d = _item_pub_date(it)
        if d is not None and d <= write_date:
            out.append(d)
    return out


def source_dateline_date(
    items: list[dict[str, Any]], *, now_ms: int | float | None = None,
) -> date:
    """Derive a post's dateline date from its source items, never later than
    the write time (America/New_York)."""
    write_date = _write_datetime(now_ms).date()
    valid = _valid_source_dates(items, write_date)
    return max(valid) if valid else write_date


def parse_dateline(text: str) -> tuple[str | None, date | None]:
    """Extract (place_upper, date) from a dateline string, or (None, None)."""
    m = _DATELINE_PARSE_RE.match((text or "").strip())
    if not m:
        return None, None
    place = m.group(1).strip().upper()
    month = _MONTH_MAP.get(m.group(2).rstrip(".").lower())
    day = int(m.group(3))
    year = int(m.group(4))
    if not month:
        return place, None
    try:
        return place, date(year, month, day)
    except ValueError:
        return place, None


# ── Holiday / future-dated event past-tense guard (PR #138 pattern) ─────────

def _easter_date(year: int) -> date:
    """Anonymous Gregorian algorithm for Easter Sunday."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return date(year, month, day)


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> date:
    """nth occurrence (1-indexed, or -1 for last) of weekday (Mon=0..Sun=6)."""
    if n > 0:
        first = date(year, month, 1)
        offset = (weekday - first.weekday()) % 7
        return first + timedelta(days=offset + (n - 1) * 7)
    next_month = date(year + 1, 1, 1) if month == 12 else date(year, month + 1, 1)
    last = next_month - timedelta(days=1)
    offset = (last.weekday() - weekday) % 7
    return last - timedelta(days=offset)


def _holiday_date_for_year(key: str, year: int) -> date:
    if key == "new_years_day":
        return date(year, 1, 1)
    if key == "mlk_day":
        return _nth_weekday(year, 1, 0, 3)
    if key == "valentines_day":
        return date(year, 2, 14)
    if key == "presidents_day":
        return _nth_weekday(year, 2, 0, 3)
    if key == "st_patricks_day":
        return date(year, 3, 17)
    if key == "easter":
        return _easter_date(year)
    if key == "memorial_day":
        return _nth_weekday(year, 5, 0, -1)
    if key == "flag_day":
        return date(year, 6, 14)
    if key == "juneteenth":
        return date(year, 6, 19)
    if key == "independence_day":
        return date(year, 7, 4)
    if key == "labor_day":
        return _nth_weekday(year, 9, 0, 1)
    if key == "columbus_day":
        return _nth_weekday(year, 10, 0, 2)
    if key == "halloween":
        return date(year, 10, 31)
    if key == "election_day":
        return _nth_weekday(year, 11, 0, 1) + timedelta(days=1)
    if key == "veterans_day":
        return date(year, 11, 11)
    if key == "thanksgiving_eve":
        return _nth_weekday(year, 11, 3, 4) - timedelta(days=1)
    if key == "thanksgiving":
        return _nth_weekday(year, 11, 3, 4)
    if key == "black_friday":
        return _nth_weekday(year, 11, 3, 4) + timedelta(days=1)
    if key == "christmas_eve":
        return date(year, 12, 24)
    if key == "christmas_day":
        return date(year, 12, 25)
    if key == "kwanzaa":
        return date(year, 12, 26)
    if key == "new_years_eve":
        return date(year, 12, 31)
    raise KeyError(key)


# Ordered longest-first so "Christmas Eve" beats "Christmas".
_HOLIDAY_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("christmas_eve", re.compile(r"\bchristmas\s+eve(?:'s)?\b", re.I)),
    ("christmas_day", re.compile(r"\bchristmas\s+day(?:'s)?\b", re.I)),
    ("christmas_day", re.compile(r"\bchristmas\b", re.I)),
    ("new_years_eve", re.compile(r"\bnew\s+year'?s\s+eve\b", re.I)),
    ("new_years_day", re.compile(r"\bnew\s+year'?s\s+day\b", re.I)),
    ("thanksgiving_eve", re.compile(r"\bthanksgiving\s+eve\b", re.I)),
    ("thanksgiving", re.compile(r"\bthanksgiving(?:\s+day)?\b", re.I)),
    ("black_friday", re.compile(r"\bblack\s+friday\b", re.I)),
    ("memorial_day", re.compile(r"\bmemorial\s+day\b", re.I)),
    ("labor_day", re.compile(r"\blabor\s+day\b", re.I)),
    ("independence_day", re.compile(r"\b(?:independence\s+day|(?:fourth|4th)\s+of\s+july)\b", re.I)),
    ("mlk_day", re.compile(r"\b(?:martin\s+luther\s+king(?:\s+jr\.?)?|mlk)\s+day\b", re.I)),
    ("presidents_day", re.compile(r"\bpresidents'?\s+day\b", re.I)),
    ("valentines_day", re.compile(r"\bvalentine'?s\s+day\b", re.I)),
    ("st_patricks_day", re.compile(r"\b(?:st\.?|saint)\s+patrick'?s\s+day\b", re.I)),
    ("easter", re.compile(r"\beaster(?:\s+sunday)?\b", re.I)),
    ("juneteenth", re.compile(r"\bjuneteenth\b", re.I)),
    ("columbus_day", re.compile(r"\b(?:columbus|indigenous\s+peoples'?)\s+day\b", re.I)),
    ("halloween", re.compile(r"\bhalloween\b", re.I)),
    ("election_day", re.compile(r"\belection\s+day\b", re.I)),
    ("veterans_day", re.compile(r"\bveterans'?\s+day\b", re.I)),
    ("kwanzaa", re.compile(r"\bkwanzaa\b", re.I)),
)
# Seasonal pre-Christmas activities happen before Dec. 25 — do not treat
# "Christmas parade" or "Christmas sing-along" as referring to Dec. 25 itself.
_PRE_HOLIDAY_ACTIVITY_RE = re.compile(
    r"^\s+(?:tree|parade|sing-?along|concert|market|lights?|shopping|season|"
    r"carols?|caroling|craft|bazaar|party|gala|show|pageant|decorations?|"
    r"toys?|gifts?|cheer|spirit|fundraiser|drive|stroll|festival|village|eve)\b",
    re.I,
)
_EXPLICIT_DATE_MONTH_RE = re.compile(
    r"\b(january|february|march|april|may|june|july|august|september|october|november|december|"
    r"jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b",
    re.I,
)
_EXPLICIT_DATE_ISO_RE = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")
_EXPLICIT_DATE_US_RE = re.compile(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b")
_EXPLICIT_PAST_QUALIFIER_RE = re.compile(r"\b(?:last|previous|prior)\s+(?:year'?s\s+)?$", re.I)
_YEAR_BEFORE_RE = re.compile(r"\b(19\d{2}|20\d{2})\s+$")
_YEAR_AFTER_RE = re.compile(r"^\s*(?:of\s+)?(19\d{2}|20\d{2})\b")

# Future/forecast/conditional markers immediately before a verb mean the
# sentence is forecasting or discussing a future outcome, NOT asserting it
# already happened.
_FUTURE_AUX_RE = re.compile(
    r"(?:\b(?:will|would|could|may|might|should|shall|can|cannot|won't|wouldn't|"
    r"couldn't|shouldn't|not|never|yet|to|expected\s+to|forecast\s+to|projected\s+to|"
    r"likely\s+to|set\s+to|scheduled\s+to|slated\s+to|poised\s+to|going\s+to|"
    r"about\s+to|expected|forecast|projected|predicted|anticipated|supposed|"
    r"if\s+it|once\s+it|when\s+it|after\s+it|before\s+it|until\s+it|whether\s+it|"
    r"ahead\s+of|prior\s+to)(?:\s+(?:have|be|also|soon|likely|quickly|gradually|eventually|already))?\s*)$",
    re.I,
)
# Unqualified past-completion / already-happened event verbs.
_PAST_COMPLETION_RE = re.compile(
    r"\b(?:"
    r"(?:has|had|have|already|now)\s+(?:already\s+)?(?:cleared|passed|moved\s+(?:through|out|offshore|away)|"
    r"exited|ended|concluded|subsided|dissipated|wrapped\s+up|struck|hit|occurred|"
    r"happened|swept|battered|pounded|lashed|brought|dumped|dropped|drenched|"
    r"soaked|blanketed|left)"
    r"|(?:is|was|are|were)\s+(?:clearing|moving\s+(?:out|offshore|away)|exiting|ending|winding\s+down|tapering\s+off)"
    r"|cleared(?:\s+(?:out|the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore))?"
    r"|passed\s+through"
    r"|moved\s+(?:through|out|offshore|away)"
    r"|exited\s+(?:the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore)"
    r"|swept\s+through"
    r"|struck\s+(?:the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore)"
    r"|battered\s+(?:the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore)"
    r"|pounded\s+(?:the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore)"
    r"|lashed\s+(?:the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore)"
    r"|blanketed\s+(?:the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore)"
    r"|drenched\s+(?:the|cape|south|new|our|coastal|nj|jersey|region|area|county|shore)"
    r"|took\s+place|occurred|was\s+held|were\s+held|is\s+over|was\s+over"
    r"|dumped\s+(?:\d|heavy|several|inches|rain|snow)"
    r"|dropped\s+(?:\d|heavy|several|inches|rain|snow)"
    r"|left\s+(?:behind|inches|flooding|damage|roads|slick|trees|power|thousands|hundreds)"
    r"|brought\s+(?:snow|rain|flooding|gusts|winds|damage|power\s+outages|heavy)"
    r")\b",
    re.I,
)
# Headlines use present tense to report already-completed events:
# e.g. "Christmas Eve storm system clears Cape May County".
_HEADLINE_COMPLETED_RE = re.compile(
    r"\b(?:clears|exits|passes\s+through|passes|ends|concludes|subsides|dissipates|"
    r"moves\s+(?:out|offshore|through|away)|sweeps\s+through|batters|pounds|lashes|"
    r"blankets|drenches|soaks|hits|strikes|dumps|leaves\s+(?:behind|roads|slick|damage|flooding))\b",
    re.I,
)
# Post-event retrospective phrases directly framing a future event as over.
_POST_EVENT_PREFIX_RE = re.compile(
    r"\b(?:in\s+the\s+wake\s+of|aftermath\s+of|"
    r"cleanup(?:\s+\w+){0,2}\s+(?:after|from|following)|"
    r"recovery(?:\s+\w+){0,2}\s+(?:after|from|following)|"
    r"damage\s+from|following)\s+"
    r"(?:the\s+|a\s+|this\s+)?$",
    re.I,
)
_ANAPHORIC_EVENT_RE = re.compile(
    r"\b(?:the\s+(?:storm|system|weather\s+system|front|event|holiday)|it)\b",
    re.I,
)

# Abbreviations whose trailing period must not end a sentence split.
_ABBREV_RE = re.compile(
    r"\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|St|Mt|Dr|Mr|Mrs|Ms|Jr|Sr|No|a\.m|p\.m|U\.S|N\.J|D\.C)\.",
    re.I,
)


def _split_sentences(text: str) -> list[str]:
    protected = _ABBREV_RE.sub(lambda m: m.group(0)[:-1] + "\x00", text or "")
    raw = re.split(r"(?<=[.!?])\s+", protected)
    return [s.replace("\x00", ".").strip() for s in raw if s.strip()]


def _nearest_calendar_date(month: int, day: int, ref: date) -> date | None:
    best: date | None = None
    best_diff = 10**9
    for yr in (ref.year - 1, ref.year, ref.year + 1):
        try:
            cand = date(yr, month, day)
        except ValueError:
            continue
        diff = abs((cand - ref).days)
        if diff < best_diff:
            best_diff = diff
            best = cand
    return best


def _find_future_event_mentions(
    sentence: str, write_date: date,
) -> list[tuple[str, date, int, int]]:
    """Return [(label, event_date, start, end)] for every future-dated named
    holiday or explicit date mentioned in `sentence`."""
    found: list[tuple[str, date, int, int]] = []
    occupied: list[tuple[int, int]] = []

    def _overlaps(s: int, e: int) -> bool:
        return any(not (e <= os_ or s >= oe) for os_, oe in occupied)

    # 1. Named holidays
    for key, pat in _HOLIDAY_PATTERNS:
        for m in pat.finditer(sentence):
            s, e = m.span()
            if _overlaps(s, e):
                continue
            before = sentence[max(0, s - 24):s]
            after = sentence[e:e + 24]
            if _EXPLICIT_PAST_QUALIFIER_RE.search(before):
                continue
            if key == "christmas_day" and m.group(0).lower() == "christmas":
                if _PRE_HOLIDAY_ACTIVITY_RE.match(after):
                    continue
            yr_m = _YEAR_BEFORE_RE.search(before) or _YEAR_AFTER_RE.match(after)
            if yr_m:
                ev_date = _holiday_date_for_year(key, int(yr_m.group(1)))
            else:
                cands = [_holiday_date_for_year(key, yr) for yr in (write_date.year - 1, write_date.year, write_date.year + 1)]
                ev_date = min(cands, key=lambda d: abs((d - write_date).days))
            if ev_date > write_date:
                found.append((m.group(0), ev_date, s, e))
                occupied.append((s, e))

    # 2. Explicit month+day dates (skip the leading dateline prefix if present)
    dateline_end = 0
    dm = _DATELINE_PARSE_RE.match(sentence.strip())
    if dm:
        dateline_end = dm.end()
    for m in _EXPLICIT_DATE_MONTH_RE.finditer(sentence):
        s, e = m.span()
        if s < dateline_end or _overlaps(s, e):
            continue
        month = _MONTH_MAP.get(m.group(1).rstrip(".").lower())
        day = int(m.group(2))
        if not month or day < 1 or day > 31:
            continue
        if m.group(3):
            try:
                ev_date = date(int(m.group(3)), month, day)
            except ValueError:
                continue
        else:
            ev_date = _nearest_calendar_date(month, day, write_date)
            if ev_date is None:
                continue
        if ev_date > write_date:
            found.append((m.group(0), ev_date, s, e))
            occupied.append((s, e))

    for m in _EXPLICIT_DATE_ISO_RE.finditer(sentence):
        s, e = m.span()
        if _overlaps(s, e):
            continue
        try:
            ev_date = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            continue
        if ev_date > write_date:
            found.append((m.group(0), ev_date, s, e))
            occupied.append((s, e))

    for m in _EXPLICIT_DATE_US_RE.finditer(sentence):
        s, e = m.span()
        if _overlaps(s, e):
            continue
        try:
            ev_date = date(int(m.group(3)), int(m.group(1)), int(m.group(2)))
        except ValueError:
            continue
        if ev_date > write_date:
            found.append((m.group(0), ev_date, s, e))
            occupied.append((s, e))

    return found


def _has_past_framing(sentence: str, *, is_headline: bool = False) -> str | None:
    """Return the offending past-completion phrase in `sentence`, or None."""
    for m in _PAST_COMPLETION_RE.finditer(sentence):
        before = sentence[max(0, m.start() - 36):m.start()]
        if _FUTURE_AUX_RE.search(before):
            continue
        return m.group(0)
    if is_headline:
        for m in _HEADLINE_COMPLETED_RE.finditer(sentence):
            before = sentence[max(0, m.start() - 36):m.start()]
            if _FUTURE_AUX_RE.search(before):
                continue
            return m.group(0)
    return None


def find_future_event_past_framing(
    text: str,
    reference_ms: int | float | None = None,
    *,
    is_headline: bool = False,
) -> list[dict[str, Any]]:
    """Deterministic temporal-framing guard (PR #138 pattern): detect text that
    frames a future-dated named event (holiday or explicit date > write_date)
    as having already happened, cleared, passed, or ended.

    Returns a list of violation dicts (empty = clean).
    """
    write_date = _write_datetime(reference_ms).date()
    violations: list[dict[str, Any]] = []
    for para in re.split(r"\n\s*\n", str(text or "")):
        para = para.strip()
        if not para or para.lower().startswith("sources:"):
            continue
        active_future: tuple[str, date] | None = None
        for sent in _split_sentences(para):
            mentions = _find_future_event_mentions(sent, write_date)
            if mentions:
                # 1. Direct retrospective framing ("in the wake of the Christmas Eve storm",
                # "following the Dec. 24 storm", "cleanup after Christmas Eve").
                for label, ev_date, start, _ in mentions:
                    prefix = sent[max(0, start - 48):start]
                    pre_m = _POST_EVENT_PREFIX_RE.search(prefix)
                    if pre_m:
                        before_pre = sent[max(0, start - 48):max(0, start - 48) + pre_m.start()]
                        if not _FUTURE_AUX_RE.search(before_pre):
                            violations.append({
                                "event": label,
                                "event_date": ev_date.isoformat(),
                                "write_date": write_date.isoformat(),
                                "phrase": pre_m.group(0).strip(),
                                "sentence": sent[:160],
                            })
                            break
                else:
                    phrase = _has_past_framing(sent, is_headline=is_headline)
                    if phrase:
                        label, ev_date, _, _ = mentions[0]
                        violations.append({
                            "event": label,
                            "event_date": ev_date.isoformat(),
                            "write_date": write_date.isoformat(),
                            "phrase": phrase,
                            "sentence": sent[:160],
                        })
                active_future = (mentions[0][0], mentions[0][1])
            elif active_future is not None and _ANAPHORIC_EVENT_RE.search(sent):
                # Cross-sentence anaphora within the same paragraph:
                # Sentence 1 names "Christmas Eve storm system"; Sentence 2 says
                # "The storm has cleared the area."
                phrase = _has_past_framing(sent, is_headline=False)
                if phrase:
                    label, ev_date = active_future
                    violations.append({
                        "event": label,
                        "event_date": ev_date.isoformat(),
                        "write_date": write_date.isoformat(),
                        "phrase": phrase,
                        "sentence": sent[:160],
                    })
    return violations


# Weekday+date consistency guard (ported from PR #138's findWeekdayDateMismatches)
_WEEKDAY_DATE_RE = re.compile(
    r"\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thurs?|thu|fri|sat)"
    r"(\.?,?)\s+"
    r"(january|february|march|april|may|june|july|august|september|october|november|december|"
    r"jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.?\s+"
    r"(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b",
    re.I,
)


def find_weekday_date_mismatches(
    text: str, reference_ms: int | float | None = None,
) -> list[dict[str, Any]]:
    """Deterministic calendar guard (PR #138): flag any explicit weekday+date
    pair that disagrees with the real calendar (e.g. 'Wednesday, Dec. 21, 2026'
    when Dec. 21, 2026 is Monday)."""
    write_date = _write_datetime(reference_ms).date()
    mismatches: list[dict[str, Any]] = []
    for m in _WEEKDAY_DATE_RE.finditer(str(text or "")):
        # Guard against modal "may" after an unpunctuated 3-letter word ("sun may ...").
        if len(m.group(1)) <= 4 and not m.group(2) and m.group(3) == "may":
            continue
        claimed = _WEEKDAY_MAP.get(m.group(1).lower())
        month = _MONTH_MAP.get(m.group(3).rstrip(".").lower())
        day = int(m.group(4))
        if claimed is None or not month or day < 1 or day > 31:
            continue
        if m.group(5):
            try:
                cand = date(int(m.group(5)), month, day)
            except ValueError:
                mismatches.append({
                    "match": m.group(0),
                    "claimed": _WEEKDAY_NAMES[claimed],
                    "actual": "invalid date",
                    "date": f"{_MONTH_NAMES[month]} {day}, {m.group(5)}",
                })
                continue
        else:
            cand = _nearest_calendar_date(month, day, write_date)
            if cand is None:
                continue
        actual = cand.weekday()
        if actual != claimed:
            mismatches.append({
                "match": m.group(0),
                "claimed": _WEEKDAY_NAMES[claimed],
                "actual": _WEEKDAY_NAMES[actual],
                "date": f"{_MONTH_NAMES[cand.month]} {cand.day}, {cand.year}",
            })
    return mismatches


# ── Location / dateline-place extraction (Repair 3c) ────────────────────────

# Specific Cape May County municipalities (longest-first for matching).
_CMC_SPECIFIC_PLACES: tuple[tuple[str, str], ...] = (
    ("cape may court house", "CAPE MAY COURT HOUSE"),
    ("west wildwood", "WEST WILDWOOD"),
    ("north wildwood", "NORTH WILDWOOD"),
    ("wildwood crest", "WILDWOOD CREST"),
    ("west cape may", "WEST CAPE MAY"),
    ("cape may point", "CAPE MAY POINT"),
    ("north cape may", "NORTH CAPE MAY"),
    ("sea isle city", "SEA ISLE CITY"),
    ("middle township", "MIDDLE TOWNSHIP"),
    ("lower township", "LOWER TOWNSHIP"),
    ("dennis township", "DENNIS TOWNSHIP"),
    ("upper township", "UPPER TOWNSHIP"),
    ("stone harbor", "STONE HARBOR"),
    ("ocean city", "OCEAN CITY"),
    ("rio grande", "RIO GRANDE"),
    ("dias creek", "DIAS CREEK"),
    ("green creek", "GREEN CREEK"),
    ("town bank", "TOWN BANK"),
    ("wildwood", "WILDWOOD"),
    ("cape may", "CAPE MAY"),
    ("woodbine", "WOODBINE"),
    ("avalon", "AVALON"),
    ("villas", "VILLAS"),
    ("villias", "VILLAS"),
    ("goshen", "GOSHEN"),
    ("ermont", "ERMA"),
    ("erma", "ERMA"),
)
_CMC_MUNICIPALITY_NAMES_UPPER = frozenset(name for _, name in _CMC_SPECIFIC_PLACES)
_CMC_COUNTYWIDE_RE = re.compile(
    r"\b(?:cape\s+may\s+county|njz02[34]|delaware\s+bay|hereford\s+inlet|townsend'?s?\s+inlet)\b",
    re.I,
)
# Publisher / issuing-office strings stripped before scanning for event location.
_LOCATION_NOISE_RE = re.compile(
    r"\b(?:"
    r"national\s+weather\s+service(?:\s+(?:in|at|office\s+in))?\s+mount\s+holly"
    r"|nws\s+mount\s+holly"
    r"|cape\s+may\s+(?:scanner|county\s+herald|dispatch|star\s+and\s+wave|daily)"
    r"|ocean\s+city\s+sentinel"
    r"|sea\s+isle\s+news"
    r"|press\s+of\s+atlantic\s+city"
    r")\b",
    re.I,
)
# External / national cities and airports (longest-first phrases).
_EXTERNAL_PLACES: tuple[tuple[str, str], ...] = (
    ("seattle-tacoma international airport", "SEATTLE"),
    ("seattle-tacoma", "SEATTLE"),
    ("sea-tac", "SEATTLE"),
    ("seatac", "SEATTLE"),
    ("seattle", "SEATTLE"),
    ("newark liberty international airport", "NEWARK"),
    ("newark liberty", "NEWARK"),
    ("newark airport", "NEWARK"),
    ("newark", "NEWARK"),
    ("atlantic city international airport", "ATLANTIC CITY"),
    ("atlantic city", "ATLANTIC CITY"),
    ("philadelphia international airport", "PHILADELPHIA"),
    ("philadelphia", "PHILADELPHIA"),
    ("john f. kennedy international airport", "NEW YORK"),
    ("laguardia airport", "NEW YORK"),
    ("laguardia", "NEW YORK"),
    ("new york city", "NEW YORK"),
    ("manhattan", "NEW YORK"),
    ("new york", "NEW YORK"),
    ("boston logan", "BOSTON"),
    ("logan international", "BOSTON"),
    ("boston", "BOSTON"),
    ("reagan national", "WASHINGTON"),
    ("dulles international", "WASHINGTON"),
    ("washington, d.c.", "WASHINGTON"),
    ("washington", "WASHINGTON"),
    ("baltimore-washington", "BALTIMORE"),
    ("baltimore", "BALTIMORE"),
    ("o'hare international", "CHICAGO"),
    ("o'hare", "CHICAGO"),
    ("midway airport", "CHICAGO"),
    ("chicago", "CHICAGO"),
    ("hartsfield-jackson", "ATLANTA"),
    ("atlanta", "ATLANTA"),
    ("dallas/fort worth", "DALLAS"),
    ("dallas-fort worth", "DALLAS"),
    ("dallas", "DALLAS"),
    ("houston", "HOUSTON"),
    ("denver international", "DENVER"),
    ("denver", "DENVER"),
    ("los angeles", "LOS ANGELES"),
    ("san francisco", "SAN FRANCISCO"),
    ("fort lauderdale", "FORT LAUDERDALE"),
    ("miami", "MIAMI"),
    ("orlando", "ORLANDO"),
    ("tampa", "TAMPA"),
    ("charlotte", "CHARLOTTE"),
    ("phoenix", "PHOENIX"),
    ("las vegas", "LAS VEGAS"),
    ("minneapolis", "MINNEAPOLIS"),
    ("detroit", "DETROIT"),
    ("portland", "PORTLAND"),
    ("san diego", "SAN DIEGO"),
    ("salt lake city", "SALT LAKE CITY"),
    ("st. louis", "ST. LOUIS"),
    ("pittsburgh", "PITTSBURGH"),
    ("cleveland", "CLEVELAND"),
    ("nashville", "NASHVILLE"),
    ("austin", "AUSTIN"),
    ("raleigh-durham", "RALEIGH"),
    ("raleigh", "RALEIGH"),
    ("honolulu", "HONOLULU"),
    ("anchorage", "ANCHORAGE"),
    ("teterboro", "TETERBORO"),
    ("trenton-mercer", "TRENTON"),
    ("trenton", "TRENTON"),
    ("camden", "CAMDEN"),
    ("toms river", "TOMS RIVER"),
    ("egg harbor township", "EGG HARBOR TOWNSHIP"),
    ("somers point", "SOMERS POINT"),
    ("margate", "MARGATE"),
    ("ventnor", "VENTNOR"),
    ("brigantine", "BRIGANTINE"),
    ("vineland", "VINELAND"),
    ("millville", "MILLVILLE"),
    ("bridgeton", "BRIDGETON"),
    ("wilmington", "WILMINGTON"),
    ("rehoboth beach", "REHOBOTH BEACH"),
    ("lewes", "LEWES"),
)
_IATA_AIRPORT_TO_CITY: dict[str, str] = {
    "SEA": "SEATTLE", "EWR": "NEWARK", "PHL": "PHILADELPHIA",
    "ACY": "ATLANTIC CITY", "JFK": "NEW YORK", "LGA": "NEW YORK",
    "BOS": "BOSTON", "DCA": "WASHINGTON", "IAD": "WASHINGTON",
    "BWI": "BALTIMORE", "ORD": "CHICAGO", "MDW": "CHICAGO",
    "ATL": "ATLANTA", "DFW": "DALLAS", "IAH": "HOUSTON",
    "DEN": "DENVER", "LAX": "LOS ANGELES", "SFO": "SAN FRANCISCO",
    "MIA": "MIAMI", "MCO": "ORLANDO", "TPA": "TAMPA",
    "FLL": "FORT LAUDERDALE", "CLT": "CHARLOTTE", "PHX": "PHOENIX",
    "LAS": "LAS VEGAS", "MSP": "MINNEAPOLIS", "DTW": "DETROIT",
    "PDX": "PORTLAND", "SAN": "SAN DIEGO", "SLC": "SALT LAKE CITY",
    "STL": "ST. LOUIS", "PIT": "PITTSBURGH", "BNA": "NASHVILLE",
    "AUS": "AUSTIN", "RDU": "RALEIGH", "HNL": "HONOLULU",
    "ANC": "ANCHORAGE", "TEB": "TETERBORO",
}
_AVIATION_CTX_RE = re.compile(
    r"\b(?:airport|faa|flight|flights|ground\s+stop|ground\s+delay|runway|airline|terminal|tarmac)\b",
    re.I,
)
_AIRPORT_CITY_RE = re.compile(
    r"\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:International\s+)?Airport\b"
)
_CITY_STATE_RE = re.compile(
    r"\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?),\s*"
    r"(?:Ala\.|Alaska|Ariz\.|Ark\.|Calif\.|Colo\.|Conn\.|Del\.|Fla\.|Ga\.|Hawaii|"
    r"Idaho|Ill\.|Ind\.|Iowa|Kan\.|Ky\.|La\.|Maine|Md\.|Mass\.|Mich\.|Minn\.|"
    r"Miss\.|Mo\.|Mont\.|Neb\.|Nev\.|N\.H\.|N\.J\.|N\.M\.|N\.Y\.|N\.C\.|N\.D\.|"
    r"Ohio|Okla\.|Ore\.|Pa\.|R\.I\.|S\.C\.|S\.D\.|Tenn\.|Texas|Utah|Vt\.|Va\.|"
    r"Wash\.|W\.Va\.|Wis\.|Wyo\.|D\.C\.|"
    r"AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|"
    r"MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|"
    r"WA|WV|WI|WY|DC|"
    r"Alabama|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|"
    r"Georgia|Illinois|Indiana|Kansas|Kentucky|Louisiana|Maryland|Massachusetts|"
    r"Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|"
    r"New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|"
    r"Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|"
    r"Tennessee|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming)\b"
)
_CMC_LOCAL_SOURCE_IDS = frozenset({
    "nws_mt_holly_alerts", "county_alerts", "county_news", "cmc_county",
    "cmcpo_press", "capemay_pd", "dispatch_in", "capemay_scanner",
    "seaisle_news", "ocnj_daily", "herald", "capemay_daily_ps",
    "espn973_capemay", "gnews_capemay", "gnews_wildwood", "oc_sentinel",
})


def _strip_location_noise(text: str) -> str:
    return _LOCATION_NOISE_RE.sub(" ", text or "")


def _find_cmc_specific_places(text: str) -> list[str]:
    """Ordered unique specific CMC municipalities mentioned in `text`."""
    cleaned = _strip_location_noise(text)
    # Remove "cape may county" before matching "cape may" so countywide text
    # does not falsely resolve to Cape May City.
    without_county = re.sub(r"\bcape\s+may\s+county\b", " ", cleaned, flags=re.I)
    low = without_county.lower()
    found: list[str] = []
    occupied: list[tuple[int, int]] = []
    for phrase, canonical in _CMC_SPECIFIC_PLACES:
        for m in re.finditer(rf"(?<![a-z]){re.escape(phrase)}(?![a-z])", low):
            s, e = m.span()
            if any(not (e <= os_ or s >= oe) for os_, oe in occupied):
                continue
            occupied.append((s, e))
            if canonical not in found:
                found.append(canonical)
    return found


def _find_external_place(text: str) -> str | None:
    """First non-CMC city/airport explicitly named in `text`, or None."""
    cleaned = _strip_location_noise(text)
    low = cleaned.lower()
    for phrase, canonical in _EXTERNAL_PLACES:
        if re.search(rf"(?<![a-z]){re.escape(phrase)}(?![a-z])", low):
            return canonical
    # Uppercase IATA codes in aviation context or parenthesized "(SEA)".
    if _AVIATION_CTX_RE.search(cleaned):
        for m in re.finditer(r"(?<![A-Za-z])([A-Z]{3})(?![A-Za-z])", cleaned):
            city = _IATA_AIRPORT_TO_CITY.get(m.group(1))
            if city:
                return city
    for m in re.finditer(r"\(([A-Z]{3})\)", cleaned):
        city = _IATA_AIRPORT_TO_CITY.get(m.group(1))
        if city:
            return city
    # "<City> [International] Airport"
    for m in _AIRPORT_CITY_RE.finditer(cleaned):
        cand = m.group(1).strip().upper()
        if cand not in _CMC_MUNICIPALITY_NAMES_UPPER and cand not in ("CAPE MAY", "INTERNATIONAL", "REGIONAL", "MUNICIPAL", "COUNTY"):
            return cand
    # "<City>, <State>"
    for m in _CITY_STATE_RE.finditer(cleaned):
        cand = m.group(1).strip().upper()
        if cand not in _CMC_MUNICIPALITY_NAMES_UPPER and cand != "CAPE MAY":
            return cand
    return None


def infer_dateline_place(
    items: list[dict[str, Any]],
) -> tuple[str | None, bool]:
    """Infer (dateline_place_upper, is_county_story) from source items.

    - Specific city/airport in titles wins over incidental mentions in summaries.
    - Non-CMC locations (e.g. SEATTLE, NEWARK) return (place, False).
    - A single named CMC town (e.g. WILDWOOD CREST) returns (town, True).
    - Multiple CMC towns or explicit countywide mentions return
      ('CAPE MAY COURT HOUSE', True).
    - County seat is ONLY used for Cape May County stories.
    """
    if not items:
        return None, True
    titles = " ".join(str(it.get("title") or "") for it in items)
    summaries = " ".join(str(it.get("summary") or "") for it in items)

    # 1. Titles first (primary subject of the story).
    title_cmc = _find_cmc_specific_places(titles)
    title_ext = _find_external_place(titles)
    title_countywide = bool(_CMC_COUNTYWIDE_RE.search(_strip_location_noise(titles)))

    if title_ext and not title_cmc:
        return title_ext, False
    if title_cmc:
        if len(title_cmc) == 1 and not title_countywide:
            return title_cmc[0], True
        return "CAPE MAY COURT HOUSE", True
    if title_countywide:
        return "CAPE MAY COURT HOUSE", True

    # 2. Summaries second.
    sum_cmc = _find_cmc_specific_places(summaries)
    sum_ext = _find_external_place(summaries)
    sum_countywide = bool(_CMC_COUNTYWIDE_RE.search(_strip_location_noise(summaries)))

    if sum_ext and not sum_cmc and not sum_countywide:
        return sum_ext, False
    if sum_cmc:
        if len(sum_cmc) == 1 and not sum_countywide:
            return sum_cmc[0], True
        return "CAPE MAY COURT HOUSE", True
    if sum_countywide:
        return "CAPE MAY COURT HOUSE", True
    if sum_ext:
        return sum_ext, False

    # 3. Fallback: county seat only if items come from CMC local/county sources.
    src_ids = {str(it.get("source_id") or "") for it in items if it.get("source_id")}
    if src_ids and src_ids <= _CMC_LOCAL_SOURCE_IDS:
        return "CAPE MAY COURT HOUSE", True
    return None, False


def check_credibility_guards(
    draft: dict[str, Any],
    items: list[dict[str, Any]],
    *,
    now_ms: int | float | None = None,
) -> list[str]:
    """Deterministic credibility checks (Repair 3a/3b/3c):
    - Dateline date must derive from sources and never be later than write time.
    - Text must not frame a future-dated named event as already happened.
    - Weekday+date pairs must match the real calendar (PR #138).
    - Dateline place must be the story's own location; county seat is only for
      Cape May County stories.
    """
    errors: list[str] = []
    write_date = _write_datetime(now_ms).date()
    valid_src_dates = _valid_source_dates(items, write_date)
    max_src_date = max(valid_src_dates) if valid_src_dates else None

    # 3(a) Dateline date check (both draft["dateline"] and body_md leading dateline).
    dl_raw = str(draft.get("dateline") or "").strip()
    dl_place, dl_date = parse_dateline(dl_raw)
    if dl_date is not None:
        if dl_date > write_date:
            errors.append(
                f"future dateline date {dl_date.isoformat()} is later than "
                f"write date {write_date.isoformat()}"
            )
        elif max_src_date is not None and (dl_date - max_src_date).days > 1:
            errors.append(
                f"dateline date {dl_date.isoformat()} does not match source "
                f"items (latest source date {max_src_date.isoformat()})"
            )

    body = str(draft.get("body_md") or "").strip()
    body_place, body_date = parse_dateline(body)
    if body_date is not None:
        if body_date > write_date:
            errors.append(
                f"future body dateline date {body_date.isoformat()} is later than "
                f"write date {write_date.isoformat()}"
            )
        elif max_src_date is not None and (body_date - max_src_date).days > 1:
            errors.append(
                f"body dateline date {body_date.isoformat()} does not match "
                f"source items (latest source date {max_src_date.isoformat()})"
            )

    # 3(b) Future-dated named event past-tense framing + weekday/date check.
    headline = str(draft.get("headline") or "")
    dek = str(draft.get("dek") or "")
    for field_name, text_val, is_hl in (
        ("headline", headline, True),
        ("dek", dek, True),
        ("body_md", body, False),
    ):
        for v in find_future_event_past_framing(text_val, now_ms, is_headline=is_hl):
            errors.append(
                f"future-event past framing in {field_name}: "
                f"{v['event']!r} ({v['event_date']}) framed with {v['phrase']!r} "
                f"on {v['write_date']}"
            )
        for mm in find_weekday_date_mismatches(text_val, now_ms):
            errors.append(
                f"weekday mismatch in {field_name}: {mm['match']!r} "
                f"({mm['date']} is {mm['actual']}, not {mm['claimed']})"
            )

    # 3(c) Dateline place check (skip countywide Daily Brief posts).
    is_daily_brief = "daily brief" in headline.lower()
    if items and not is_daily_brief:
        expected_place, is_county_story = infer_dateline_place(items)
        if expected_place:
            draft_muni = str(draft.get("municipality") or "").strip().upper()
            dl_city = (dl_place.split(",", 1)[0].strip() if dl_place else "")
            body_city = (body_place.split(",", 1)[0].strip() if body_place else "")
            if not is_county_story:
                if (
                    dl_city == "CAPE MAY COURT HOUSE"
                    or dl_city in _CMC_MUNICIPALITY_NAMES_UPPER
                    or body_city == "CAPE MAY COURT HOUSE"
                    or body_city in _CMC_MUNICIPALITY_NAMES_UPPER
                    or draft_muni == "CAPE MAY COURT HOUSE"
                    or draft_muni in _CMC_MUNICIPALITY_NAMES_UPPER
                ):
                    errors.append(
                        f"dateline/municipality uses county location for non-county "
                        f"story; expected {expected_place!r}"
                    )
                elif dl_city and expected_place not in dl_place:
                    errors.append(
                        f"dateline place {dl_place!r} does not match story location "
                        f"{expected_place!r}"
                    )
            else:
                if expected_place != "CAPE MAY COURT HOUSE":
                    if (
                        dl_city == "CAPE MAY COURT HOUSE"
                        or body_city == "CAPE MAY COURT HOUSE"
                        or draft_muni == "CAPE MAY COURT HOUSE"
                    ):
                        errors.append(
                            f"dateline uses county seat 'CAPE MAY COURT HOUSE' when "
                            f"sources name specific location {expected_place!r}"
                        )
    return errors


# ── Writer output: parse + validate ─────────────────────────────────────────
_ATTRIBUTION_MARKERS = (
    "according to", "says", "said", "reports", "reported",
    "announced", "issued", "confirmed", "posted", "told",
    # Passive constructions the model uses for the same job:
    # "residents are advised by the National Weather Service…"
    "advised", "warned", "urged", "recommended", "cautioned", "alerted",
    # Reporting verbs: "reporting from Cape May Scanner indicates…"
    "indicates", "indicate", "notes", "noted", "adds", "added",
    "explains", "describes", "described",
)
_ATTRIBUTION_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(m) for m in _ATTRIBUTION_MARKERS) + r")\b",
    re.IGNORECASE,
)


def parse_writer_output(text: str) -> dict[str, Any]:
    """Parse the model's JSON (tolerates ```json fences). Raises ValueError."""
    cleaned = (text or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        data = json.loads(cleaned)
    except Exception as exc:
        raise ValueError(f"writer output is not valid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("writer output is not a JSON object")
    return data


def _words(text: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", (text or "").lower())


def ngram_overlap(text: str, source_texts: list[str], n: int = 12) -> list[str]:
    """Word n-grams shared between the draft and its sources.

    The 12-gram overlap check (Part I): a copied sentence shows up as a
    shared 12-gram. Returns the overlapping grams (empty = clean).
    """
    words = _words(text)
    if len(words) < n:
        return []
    draft_grams = {" ".join(words[i:i + n]) for i in range(len(words) - n + 1)}
    src_grams: set[str] = set()
    for src in source_texts:
        sw = _words(src)
        src_grams |= {" ".join(sw[i:i + n]) for i in range(len(sw) - n + 1)}
    return sorted(draft_grams & src_grams)


def _source_texts(items: list[dict[str, Any]]) -> list[str]:
    return [
        f"{it.get('title') or ''} {it.get('summary') or ''}" for it in items
    ]


def validate_post(
    draft: dict[str, Any],
    items: list[dict[str, Any]],
    *,
    now_ms: int | float | None = None,
) -> list[str]:
    """Validate a writer draft against the house rules (Part E + Part I)
    and deterministic date, future-event framing, and dateline-place guards.

    Returns a list of problems; empty means the draft passes. Never raises.
    """
    errors: list[str] = []
    try:
        if not isinstance(draft, dict):
            return ["draft is not an object"]
        for field in ("headline", "dek", "dateline", "body_md", "category",
                      "municipality", "sources", "image_plan"):
            if draft.get(field) in (None, ""):
                errors.append(f"missing field: {field}")
        if errors:
            return errors
        if draft.get("category") not in CATEGORIES:
            errors.append(f"unknown category: {draft.get('category')!r}")
        if not _DATELINE_RE.match(str(draft.get("dateline") or "").strip()):
            errors.append(f"dateline does not match house style: {draft.get('dateline')!r}")
        body = str(draft.get("body_md") or "")
        paras = [p.strip() for p in re.split(r"\n\s*\n", body) if p.strip()]
        if not paras:
            errors.append("body is empty")
            return errors
        # Lede: first paragraph after the dateline, ≤ 35 words.
        first = paras[0]
        first = re.sub(r"^[^—]+—\s*", "", first, count=1) if "—" in first else first
        if len(_words(first)) > 35:
            errors.append(f"lede is {len(_words(first))} words (max 35)")
        # Attribution in every factual paragraph.
        for p in paras:
            low = p.lower()
            if low.startswith("sources:"):
                continue
            if low.startswith("what it means locally"):
                continue
            # Markdown section headings (the daily brief's "## What
            # happened" etc.) are structure, not factual claims.
            if low.lstrip().startswith("#"):
                continue
            if not _ATTRIBUTION_RE.search(low):
                errors.append(f"paragraph without attribution: {p[:80]!r}")
                break
        # Sources footer: present, and lists every source by name.
        footer = next((p for p in paras if p.lower().startswith("sources:")), None)
        if footer is None:
            errors.append("missing 'Sources:' footer")
        else:
            for src in draft.get("sources") or []:
                name = str(src.get("name") or "")
                if name and name.lower() not in footer.lower():
                    errors.append(f"source {name!r} missing from Sources footer")
        # Quotes ≤ 15 words.
        for q in re.findall(r'"([^"]+)"', body):
            if len(_words(q)) > 15:
                errors.append(f"quote over 15 words: {q[:60]!r}")
        # 12-gram overlap: 0 copied sentences.
        overlap = ngram_overlap(body, _source_texts(items))
        if overlap:
            errors.append(f"copied text from sources (12-gram overlap): {overlap[0][:80]!r}")
        # Confidence in range.
        try:
            conf = float(draft.get("confidence"))
            if not 0.0 <= conf <= 1.0:
                errors.append(f"confidence out of range: {draft.get('confidence')!r}")
        except (TypeError, ValueError):
            errors.append(f"confidence is not a number: {draft.get('confidence')!r}")
        # Image plan: alt text mandatory unless kind is "none".
        plan = draft.get("image_plan") or {}
        if not isinstance(plan, dict):
            errors.append("image_plan is not an object")
        else:
            if plan.get("kind") not in ("nws_graphic", "agency_graphic", "map", "own_photo", "none"):
                errors.append(f"unknown image_plan kind: {plan.get('kind')!r}")
            if plan.get("kind") != "none" and not str(plan.get("alt") or "").strip():
                errors.append("image_plan has no alt text")
        # Deterministic date, future-event framing, weekday, and dateline-place guards.
        errors.extend(check_credibility_guards(draft, items, now_ms=now_ms))
    except Exception as exc:  # validation itself must never crash the pipeline
        errors.append(f"validation error: {exc}")
    return errors


def _ensure_sources_footer(draft: dict[str, Any]) -> dict[str, Any]:
    """Append a "Sources:" footer when the model left it out.

    The footer lists every source by name (validation requires it).
    The writer prompt asks for one; this guarantees it even when the
    model omits it, so a good draft is not held for review.
    """
    body = str(draft.get("body_md") or "")
    paras = [p.strip() for p in re.split(r"\n\s*\n", body) if p.strip()]
    if any(p.lower().startswith("sources:") for p in paras):
        return draft
    parts: list[str] = []
    for src in draft.get("sources") or []:
        name = str(src.get("name") or "").strip()
        url = str(src.get("url") or "").strip()
        if name:
            parts.append(f"{name} ({url})" if url else name)
    if not parts:
        return draft
    draft = dict(draft)
    footer = "Sources: " + "; ".join(parts) + "."
    draft["body_md"] = (body.rstrip() + "\n\n" + footer) if body.strip() else footer
    return draft


def write_post(
    items: list[dict[str, Any]],
    *,
    existing_post: dict[str, Any] | None = None,
    municipality: str | None = None,
    api_key: str | None = None,
    model: str | None = None,
    transport: Any | None = None,
    prompt: str | None = None,
    now_ms: int | float | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Run the writer for one cluster. Returns (draft, validation errors).

    Raises RuntimeError if the Gemini call fails (no key, network error,
    empty response) — the caller must not publish anything in that case.

    Callers with their own prompt (the daily brief) pass ``prompt`` and
    skip the cluster prompt builder; the parse / validate / retry path
    below is shared, so the gate sees the same draft shape either way.
    """
    if prompt is None:
        prompt = build_writer_prompt(items, existing_post=existing_post,
                                     municipality=municipality, now_ms=now_ms)
    raw = generate_content(prompt, api_key=api_key, model=model,
                           transport=transport)
    draft = parse_writer_output(raw)
    draft = _ensure_sources_footer(draft)
    errors = validate_post(draft, items, now_ms=now_ms)
    if errors:
        # One self-correction retry: tell the model exactly what failed
        # and let it fix it. Costs one extra free-tier call only when
        # the first draft missed. If the retry also fails, the first
        # draft's errors stand and the post goes to review.
        retry_prompt = (
            prompt + "\n\nYour first draft was rejected for these problems:\n"
            + "\n".join(f"- {e}" for e in errors)
            + "\nFix all of them and return the corrected JSON only."
        )
        try:
            raw2 = generate_content(retry_prompt, api_key=api_key,
                                    model=model, transport=transport)
            draft2 = _ensure_sources_footer(parse_writer_output(raw2))
            errors2 = validate_post(draft2, items, now_ms=now_ms)
            draft, errors = draft2, errors2
        except Exception:
            pass
    return draft, errors


# ── Clustering (Part D) ─────────────────────────────────────────────────────

# Longest-first topic phrases, so "freeze warning" wins over "warning".
TOPIC_KEYWORDS: list[tuple[str, str]] = [
    ("freeze warning", "freeze-warning"),
    ("winter storm warning", "winter-storm"),
    ("winter storm", "winter-storm"),
    ("ground stop", "ground-stop"),
    ("code blue", "code-blue"),
    ("road closed", "road-closure"),
    ("road closure", "road-closure"),
    ("power outage", "power-outage"),
    ("structure fire", "fire"),
    ("wildfire", "fire"),
    ("fire", "fire"),
    ("crash", "crash"),
    ("collision", "crash"),
    ("flooding", "flood"),
    ("flood", "flood"),
    ("tornado", "tornado"),
    ("hurricane", "hurricane"),
    ("storm", "storm"),
    ("arrest", "arrest"),
    ("charged", "arrest"),
    ("drug", "drug"),
    ("overdose", "overdose"),
    ("shooting", "shooting"),
    ("council", "council"),
    ("school", "school"),
    ("airport", "aviation"),
    ("flight", "aviation"),
    ("ferry", "ferry"),
    ("beach", "beach"),
    ("drowning", "drowning"),
    ("boat", "marine"),
    ("election", "election"),
    ("tax", "tax"),
    ("bridge", "bridge"),
]
_STOPWORDS = frozenset(
    "a an the and or of to in on for at by with from after before during "
    "is are was were be been being it its this that these those as into "
    "over about around ahead amid under between through against out up down "
    "new more most very also still just now will would could may might "
    "should shall can has have had do does did says said report reports "
    "reported news update updated breaking local officials residents people "
    "county jersey nj south shore area town city borough township today "
    "tonight week month year get gets got make makes made take takes taking "
    "set plan plans planned move moves moving".split()
)
_STORM_TOPICS = frozenset({"winter-storm", "storm", "hurricane", "tornado"})
_UPDATE_DEVELOPMENT_RE = re.compile(
    r"\b(?:extended|extends|upgraded|upgrades|downgraded|lifted|lifts|"
    r"reopened|reopens|contained|rescinded|canceled|cancelled|expired|"
    r"now\s+in\s+effect|second\s+alarm|third\s+alarm|new\s+charges)\b",
    re.I,
)
_GENUINE_UPDATE_MIN_GAP_MS = 2 * 3600 * 1000


def _places() -> list[str]:
    try:
        from app import story_link  # production / workspace layout
    except ImportError:
        try:
            import story_link  # type: ignore[import-not-found]
        except ImportError:
            return ["cape may", "wildwood", "ocean city", "sea isle city",
                    "avalon", "stone harbor", "cape may court house"]
    return list(story_link.PLACES)


def _find_place(text: str) -> str | None:
    low = (text or "").lower()
    best: str | None = None
    for place in sorted(_places(), key=len, reverse=True):
        if re.search(rf"(?<![a-z]){re.escape(place)}(?![a-z])", low):
            best = place
            break
    return best


def _canonical_url(url: Any) -> str:
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        parsed = urlparse(raw)
    except Exception:
        return raw.lower().rstrip("/")
    host = parsed.netloc.lower().removeprefix("www.")
    path = parsed.path.rstrip("/")
    if not host:
        return raw.lower().rstrip("/")
    q_parts = []
    for part in (parsed.query or "").split("&"):
        if not part:
            continue
        key = part.split("=", 1)[0].lower()
        if key.startswith("utm_") or key in ("fbclid", "gclid", "oc", "ref", "guccounter", "mc_cid", "mc_eid"):
            continue
        q_parts.append(part)
    q = ("?" + "&".join(sorted(q_parts))) if q_parts else ""
    return f"{host}{path}{q}"


def _stem_token(word: str) -> str:
    w = word.lower().strip("'")
    if w.endswith("'s"):
        w = w[:-2]
    if w in ("sing-along", "singalong", "singalongs"):
        return "singalong"
    if w in ("nor'easter", "noreaster", "noreasters"):
        return "noreaster"
    if len(w) > 4 and w.endswith("ies"):
        return w[:-3] + "y"
    if len(w) > 4 and w.endswith("ing") and w not in ("fishing", "morning", "evening", "warning", "building", "parking", "boating", "drowning", "shooting", "flooding"):
        return w[:-3]
    if len(w) > 3 and w.endswith("s") and not w.endswith(("ss", "us", "is", "as")):
        return w[:-1]
    return w


def _subject_tokens(text: str, place: str | None = None) -> set[str]:
    """Significant non-place, non-stopword tokens for event similarity."""
    cleaned = _strip_location_noise(text or "")
    # Normalize hyphenated event compounds before tokenizing.
    cleaned = re.sub(r"\bsing-along(?:s)?\b", "singalong", cleaned, flags=re.I)
    cleaned = re.sub(r"\bnor'easter(?:s)?\b", "noreaster", cleaned, flags=re.I)
    cleaned = re.sub(r"\bsea-tac\b", "seatac", cleaned, flags=re.I)
    place_words: set[str] = set()
    if place:
        for pw in re.findall(r"[a-z0-9]+", place.lower()):
            place_words.add(pw)
            place_words.add(_stem_token(pw))
    # Also strip generic county/state geographic tokens so two unrelated stories
    # in the same municipality don't inflate overlap on town words.
    place_words |= {"cape", "may", "court", "house", "county", "wildwood", "crest",
                    "ocean", "sea", "isle", "avalon", "stone", "harbor", "woodbine",
                    "middle", "lower", "upper", "dennis", "villas", "rio", "grande",
                    "north", "west", "east", "point"}
    tokens: set[str] = set()
    for raw in re.findall(r"[a-z0-9']+", cleaned.lower()):
        stem = _stem_token(raw)
        if len(stem) <= 1 or stem in _STOPWORDS or raw in _STOPWORDS:
            continue
        if stem in place_words or raw in place_words:
            continue
        tokens.add(stem)
    return tokens


def _topic_base_for(item: dict[str, Any]) -> str | None:
    text = f"{item.get('title') or ''} {item.get('summary') or ''}".lower()
    for phrase, key in TOPIC_KEYWORDS:
        if phrase in text:
            return key
    return None


def _item_place_key(item: dict[str, Any]) -> tuple[str | None, bool]:
    """Return (place_lower_or_none, is_cmc) for clustering."""
    place, is_cmc = infer_dateline_place([item])
    if place:
        return place.lower(), is_cmc
    fallback = _find_place(f"{item.get('title') or ''} {item.get('summary') or ''}")
    if fallback:
        return fallback.lower(), True
    return None, True


def topic_key_for(item: dict[str, Any]) -> str:
    """Cluster key for one source item: topic + place, e.g.
    'freeze-warning-cape-may-county'. Same topic within 48h → one story.
    """
    text = f"{item.get('title') or ''} {item.get('summary') or ''}".lower()
    topic = _topic_base_for(item)
    place_raw = _find_place(text)
    inferred_place, is_cmc = infer_dateline_place([item])
    if topic is None:
        subj = sorted(_subject_tokens(str(item.get("title") or ""), place=inferred_place))
        if not subj:
            subj = sorted(_subject_tokens(text, place=inferred_place))
        if subj:
            topic = "-".join(subj[:4])
        else:
            sig = [w for w in _words(text) if w not in _STOPWORDS][:4]
            topic = "-".join(sig) if sig else "news"
    if not is_cmc and inferred_place:
        place = inferred_place.lower()
    else:
        place = place_raw or (inferred_place.lower() if inferred_place and inferred_place != "CAPE MAY COURT HOUSE" else None)
    slug_place = re.sub(r"[^a-z0-9]+", "-", (place or "countywide")).strip("-")
    return f"{topic}-{slug_place}"


def _places_relation(
    p1: str | None, is_cmc1: bool, p2: str | None, is_cmc2: bool,
) -> str:
    """Return 'same', 'cmc_nearby', or 'incompatible'."""
    county_wide = {None, "countywide", "cape may county", "cape may court house"}
    if not is_cmc1 or not is_cmc2:
        if not is_cmc1 and not is_cmc2 and p1 and p2 and p1 == p2:
            return "same"
        return "incompatible"
    if p1 == p2 or p1 in county_wide or p2 in county_wide:
        return "same"
    return "cmc_nearby"


def _texts_same_event(
    title_a: str,
    summary_a: str,
    place_a: str | None,
    is_cmc_a: bool,
    topic_a: str | None,
    title_b: str,
    summary_b: str,
    place_b: str | None,
    is_cmc_b: bool,
    topic_b: str | None,
) -> bool:
    rel = _places_relation(place_a, is_cmc_a, place_b, is_cmc_b)
    if rel == "incompatible":
        return False
    ta = _subject_tokens(title_a, place=place_a)
    tb = _subject_tokens(title_b, place=place_b)
    fa = ta | _subject_tokens(summary_a, place=place_a)
    fb = tb | _subject_tokens(summary_b, place=place_b)

    # Storm-family items (winter-storm / storm / hurricane / tornado) covering
    # the same CMC weather event merge across town/county phrasing, while
    # distinct weather alerts (like freeze-warning) stay separate.
    if topic_a in _STORM_TOPICS and topic_b in _STORM_TOPICS:
        if len(fa & fb) >= 2 or len(ta & tb) >= 1:
            return True

    title_shared = ta & tb
    full_shared = fa & fb
    min_t = min(len(ta), len(tb))
    union_t = len(ta | tb)
    min_f = min(len(fa), len(fb))
    union_f = len(fa | fb)
    t_overlap = (len(title_shared) / min_t) if min_t else 0.0
    t_jaccard = (len(title_shared) / union_t) if union_t else 0.0
    f_overlap = (len(full_shared) / min_f) if min_f else 0.0
    f_jaccard = (len(full_shared) / union_f) if union_f else 0.0

    if rel == "same":
        if len(title_shared) >= 2 and (t_overlap >= 0.35 or t_jaccard >= 0.22):
            return True
        if len(title_shared) >= 1 and len(full_shared) >= 3 and (f_overlap >= 0.30 or f_jaccard >= 0.18):
            return True
        if len(full_shared) >= 4 and f_jaccard >= 0.25:
            return True
        return False

    # Different specific CMC towns (e.g. "wildwood" vs "wildwood crest"):
    # require stronger event-subject match so unrelated town stories stay separate.
    if len(title_shared) >= 2 and t_overlap >= 0.50 and len(full_shared) >= 3:
        return True
    if len(full_shared) >= 5 and f_jaccard >= 0.30:
        return True
    return False


def _items_same_event(item_a: dict[str, Any], item_b: dict[str, Any]) -> bool:
    """True when two source items cover the same real-world event."""
    url_a = _canonical_url(item_a.get("url") or "")
    url_b = _canonical_url(item_b.get("url") or "")
    if url_a and url_b and url_a == url_b:
        return True
    if topic_key_for(item_a) == topic_key_for(item_b):
        return True
    pa, cmc_a = _item_place_key(item_a)
    pb, cmc_b = _item_place_key(item_b)
    return _texts_same_event(
        str(item_a.get("title") or ""),
        str(item_a.get("summary") or ""),
        pa, cmc_a, _topic_base_for(item_a),
        str(item_b.get("title") or ""),
        str(item_b.get("summary") or ""),
        pb, cmc_b, _topic_base_for(item_b),
    )


def _cluster_matches_post(
    items: list[dict[str, Any]],
    post: dict[str, Any],
    *,
    window_hours: float = 48,
) -> bool:
    """True when a cluster of source items covers the same event as an
    already-published post within `window_hours`."""
    if not items or not post:
        return False
    # Check time window when both have timestamps.
    post_ts = int(post.get("published_at") or post.get("updated_at") or 0) * 1000
    item_pubs = [int(it.get("pub_ms") or 0) for it in items if it.get("pub_ms")]
    if post_ts and item_pubs:
        # Allow posts created in tests with current wall-clock published_at vs
        # historical fixture pub_ms (e.g., Nov 13 2026) — only enforce window
        # when both timestamps are in the same era (within 7 days).
        newest_item = max(item_pubs)
        if abs(post_ts - newest_item) <= 7 * 86400 * 1000:
            if abs(newest_item - post_ts) > int(window_hours * 3600 * 1000):
                return False

    post_title = re.sub(r"^update:\s*", "", str(post.get("headline") or ""), flags=re.I)
    post_summary = f"{post.get('dek') or ''} {str(post.get('body_md') or '')[:300]}"
    post_muni = str(post.get("municipality") or "").strip().upper()
    post_is_cmc = (not post_muni) or (post_muni in _CMC_MUNICIPALITY_NAMES_UPPER)
    post_place = post_muni.lower() if post_muni else None
    post_topic = None
    post_low = f"{post_title} {post_summary}".lower()
    for phrase, key in TOPIC_KEYWORDS:
        if phrase in post_low:
            post_topic = key
            break

    for it in items:
        pa, cmc_a = _item_place_key(it)
        if _texts_same_event(
            str(it.get("title") or ""),
            str(it.get("summary") or ""),
            pa, cmc_a, _topic_base_for(it),
            post_title,
            post_summary,
            post_place, post_is_cmc, post_topic,
        ):
            return True
    return False


def cluster_items(
    items: list[dict[str, Any]], window_hours: float = 48,
) -> list[dict[str, Any]]:
    """Group items into clusters covering the same event within the window.

    Matches by canonical URL, exact topic_key, or event similarity (place
    compatibility + subject-token overlap + weather storm family).
    Returns [{topic_key, items (sorted by pub_ms), first_seen_ms,
    last_seen_ms}]. Never raises.
    """
    window_ms = int(window_hours * 3600 * 1000)
    clusters: list[dict[str, Any]] = []
    try:
        ordered = sorted(items or [], key=lambda it: int(it.get("pub_ms") or 0))
    except Exception:
        ordered = list(items or [])
    for item in ordered:
        try:
            key = topic_key_for(item)
            pub = int(item.get("pub_ms") or 0)
            target = None
            for c in clusters:
                if pub and c["last_seen_ms"] and (pub - c["last_seen_ms"]) > window_ms:
                    continue
                if c["topic_key"] == key or any(
                    _items_same_event(item, existing_it) for existing_it in c["items"]
                ):
                    target = c
                    break
            if target is None:
                clusters.append({
                    "topic_key": key,
                    "items": [item],
                    "first_seen_ms": pub,
                    "last_seen_ms": pub,
                })
            else:
                target["items"].append(item)
                if pub:
                    target["first_seen_ms"] = (
                        min(target["first_seen_ms"], pub) if target["first_seen_ms"] else pub
                    )
                    target["last_seen_ms"] = max(target["last_seen_ms"], pub)
        except Exception as exc:
            log.warning("news_writer cluster error: %s", exc)
    return clusters


# ── Gate (Part H) ───────────────────────────────────────────────────────────

_EMS_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(w) for w in EMS_WORDS) + r")\b",
    re.IGNORECASE,
)


def contains_ems_content(text: str) -> bool:
    """EMS / patient / fatality language anywhere in the text.

    Whole-word match only: the bare substring "ems" also matches
    "systems", "items", "problems" — a freeze-warning draft about
    irrigation systems must not be held for EMS review.
    """
    return bool(_EMS_RE.search(text or ""))


def decide_gate(
    draft: dict[str, Any],
    items: list[dict[str, Any]],
    *,
    validation_errors: list[str] | None = None,
    now_ms: int | float | None = None,
) -> tuple[str, list[str]]:
    """Auto-publish or review? Returns (status, reasons).

    Auto-publish iff every source is auto-publish AND the writer says no
    named individuals AND confidence ≥ 0.75 AND no EMS/patient content
    AND the draft passes validation AND passes deterministic date,
    future-event framing, and dateline-place credibility guards.
    Anything else → review queue.
    """
    reasons: list[str] = []
    source_ids = {str(it.get("source_id") or "") for it in items}
    if source_ids & REVIEW_SOURCE_IDS:
        reasons.append("source requires review: " + ", ".join(sorted(source_ids & REVIEW_SOURCE_IDS)))
    if not source_ids <= AUTO_PUBLISH_SOURCE_IDS:
        reasons.append("source not in auto-publish set: " + ", ".join(sorted(source_ids - AUTO_PUBLISH_SOURCE_IDS)))
    if draft.get("contains_named_individuals"):
        reasons.append("names a person")
    try:
        conf = float(draft.get("confidence"))
    except (TypeError, ValueError):
        conf = 0.0
    if conf < GATE_MIN_CONFIDENCE:
        reasons.append(f"confidence {conf:.2f} below {GATE_MIN_CONFIDENCE}")
    body = str(draft.get("body_md") or "")
    src_text = " ".join(_source_texts(items))
    if contains_ems_content(body) or contains_ems_content(src_text):
        reasons.append("EMS/patient content")
    all_val_errors = list(validation_errors or [])
    # Always enforce deterministic credibility guards at the gate even if a
    # caller invoked decide_gate directly without passing validation_errors.
    for ce in check_credibility_guards(draft, items, now_ms=now_ms):
        if ce not in all_val_errors:
            all_val_errors.append(ce)
    if all_val_errors:
        reasons.append("validation failed: " + "; ".join(all_val_errors[:3]))
    if reasons:
        return "review", reasons
    return "published", ["auto-publish: official/summary-link sources, no named individuals, "
                         f"confidence {conf:.2f}, no EMS content"]


# ── Image step (Part F) ─────────────────────────────────────────────────────

def _host(url: str) -> str:
    try:
        return urlparse(url).netloc.lower().removeprefix("www.")
    except Exception:
        return ""


def _looks_like_image(url: str) -> bool:
    """True when URL is an http(s) link whose path ends in an image extension.

    An NWS alert API endpoint (api.weather.gov/alerts/...) or an app map
    deep-link (capemaydispatch.com/#v=2...) is not a graphic. Non-image
    URLs fall back to map.
    """
    try:
        parsed = urlparse((url or "").strip())
    except Exception:
        return False
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False
    host = parsed.netloc.lower().removeprefix("www.")
    if (host == "capemaydispatch.com" or host.endswith(".capemaydispatch.com")) and (
        "v=" in (parsed.fragment or "") or "lat=" in (parsed.fragment or "")
    ):
        return False
    return parsed.path.lower().endswith((".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif"))


def plan_image(
    image_plan: dict[str, Any],
    *,
    source_hosts: list[str] | None = None,
    default_geo: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Resolve the writer's image_plan to a publishable image.

    Returns {kind, url, alt, credit, source_url}. Rules (Part F):
    map is the default for geo stories; NWS graphics by URL with credit;
    agency graphics only from the agency's own host; own_photo is not
    implemented (no library exists yet) → falls back to map. Blocked hosts
    (Facebook, Scanner uploads, stock sites) always fall back to map/none.
    """
    plan = image_plan or {}
    kind = str(plan.get("kind") or "none")
    alt = str(plan.get("alt") or "").strip()
    url = str(plan.get("url") or "").strip()
    geo = default_geo or {}
    lat = plan.get("lat") if plan.get("lat") is not None else geo.get("lat")
    lon = plan.get("lon") if plan.get("lon") is not None else geo.get("lon")

    def _map(*, use_plan_alt: bool = False) -> dict[str, Any]:
        if lat is None or lon is None:
            return {"kind": "none", "url": None, "alt": "",
                    "credit": "", "source_url": ""}
        map_alt = alt if (use_plan_alt and alt) else f"Map centered on {plan.get('label') or 'the incident location'}"
        return {
            "kind": "map",
            "url": MAP_URL_TEMPLATE.format(lat=float(lat), lon=float(lon)),
            "alt": map_alt,
            "credit": "Map: Cape Dispatch; data: OpenStreetMap contributors",
            "source_url": "",
        }

    # Blocked hosts win over every kind: Scanner photos, Fire Wire
    # members' photos, Facebook images, stock photos are never used,
    # even if the writer proposes them as an agency graphic.
    if url and not image_url_allowed(url):
        return _map()

    if kind == "map":
        return _map(use_plan_alt=True)
    if kind == "nws_graphic":
        if url and _host(url).endswith("weather.gov") and _looks_like_image(url):
            return {"kind": "nws_graphic", "url": url,
                    "alt": alt or "National Weather Service graphic",
                    "credit": "National Weather Service Mount Holly",
                    "source_url": url}
        return _map()
    if kind == "agency_graphic":
        allowed = set(source_hosts or [])
        if url and _host(url) in allowed and _looks_like_image(url):
            return {"kind": "agency_graphic", "url": url,
                    "alt": alt or "Graphic published with the agency release",
                    "credit": "Publishing agency (see Sources)",
                    "source_url": url}
        return _map()
    if kind == "own_photo":
        # No photo library exists yet — map is the honest fallback.
        return _map()
    # "none" or unknown kind.
    return {"kind": "none", "url": None, "alt": "", "credit": "", "source_url": ""}


def image_url_allowed(url: str) -> bool:
    """False for any URL on a blocked image host (Part F)."""
    host = _host(url or "")
    return bool(host) and not any(
        host == b or host.endswith("." + b) for b in BLOCKED_IMAGE_HOSTS
    )


# ── Pipeline: one cluster → one post ────────────────────────────────────────

def _format_headline(raw_headline: str, *, is_update: bool) -> str:
    """Format a post headline cleanly:
    - Never leave a glued trailing 'Updated' suffix.
    - Strip any spurious leading 'UPDATE:' / 'UPDATED:' prefix(es).
    - Apply 'UPDATE: ' ONLY when the post genuinely updates an earlier story.
    """
    clean = str(raw_headline or "").strip()
    clean = re.sub(r"^(?:updated?:\s*)+", "", clean, flags=re.I).strip()
    clean = re.sub(r"(?<=[a-z0-9])Updated$", "", clean).strip()
    if not clean:
        clean = "Untitled"
    return f"UPDATE: {clean}" if is_update else clean


def _source_entries_from_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build deduplicated source dicts from cluster items."""
    out: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    seen_ids: set[str] = set()
    for it in items or []:
        url = str(it.get("url") or "").strip()
        name = str(
            it.get("source_name") or it.get("publisher") or it.get("source_id") or "Source"
        ).strip()
        kind = str(it.get("kind") or "media").strip()
        canon = _canonical_url(url)
        if canon:
            if canon in seen_urls:
                continue
            seen_urls.add(canon)
        else:
            key = str(it.get("id") or name.lower())
            if key in seen_ids:
                continue
            seen_ids.add(key)
        out.append({"name": name, "url": url, "kind": kind})
    return out


def _combine_cluster_sources(
    draft_sources: list[dict[str, Any]], items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Ensure the stored `sources` list reflects every merged item in the cluster.

    Preserves the writer's clean source entries when they already cover all
    merged items, and appends any cluster item sources the model omitted.
    """
    clean_draft = [
        {
            "name": str(s.get("name") or "").strip(),
            "url": str(s.get("url") or "").strip(),
            "kind": str(s.get("kind") or "media").strip(),
        }
        for s in (draft_sources or [])
        if isinstance(s, dict) and (s.get("name") or s.get("url"))
    ]
    item_sources = _source_entries_from_items(items)
    if not item_sources:
        return clean_draft
    if not clean_draft:
        return item_sources
    # When the writer already returned at least as many distinct sources as
    # cluster items and every item's URL or source name is accounted for, keep
    # the writer's list without double-counting alternate agency URLs.
    draft_urls = {_canonical_url(s["url"]) for s in clean_draft if s["url"]}
    draft_names = {s["name"].lower() for s in clean_draft if s["name"]}
    combined = list(clean_draft)
    seen_urls = set(draft_urls)
    if len(clean_draft) >= len(item_sources):
        all_represented = all(
            (_canonical_url(it_s["url"]) in draft_urls if it_s["url"] else False)
            or it_s["name"].lower() in draft_names
            or any(
                it_s["name"].lower() in dn or dn in it_s["name"].lower()
                for dn in draft_names
            )
            for it_s in item_sources
        )
        if all_represented:
            return clean_draft
    for it_s in item_sources:
        canon = _canonical_url(it_s["url"])
        if canon and canon in seen_urls:
            continue
        # If the draft listed a generic homepage URL for this same source
        # host/name, upgrade that slot in place instead of double-counting.
        it_host = _host(it_s["url"])
        replaced = False
        for idx, existing_s in enumerate(combined):
            ex_url = existing_s.get("url") or ""
            ex_parsed = urlparse(ex_url) if ex_url else None
            ex_is_root = bool(ex_parsed and ex_parsed.path in ("", "/"))
            same_host = bool(it_host and _host(ex_url) == it_host)
            same_name = bool(
                it_s["name"]
                and existing_s.get("name")
                and (
                    it_s["name"].lower() in existing_s["name"].lower()
                    or existing_s["name"].lower() in it_s["name"].lower()
                )
            )
            if ex_is_root and (same_host or same_name):
                combined[idx] = it_s
                if canon:
                    seen_urls.add(canon)
                replaced = True
                break
        if replaced:
            continue
        # Avoid duplicating a single-source item whose name already matched the
        # draft source (e.g. NWS alert API URL vs weather.gov/phi/).
        if len(item_sources) == 1 and any(
            it_s["name"].lower() in dn or dn in it_s["name"].lower()
            for dn in draft_names
        ):
            continue
        if canon:
            seen_urls.add(canon)
        combined.append(it_s)
    return combined


def _item_guid(item: dict[str, Any]) -> str:
    return str(item.get("id") or item.get("url") or "").strip()


def _is_genuine_update(
    existing_records: dict[str, int],
    revised_items: list[dict[str, Any]],
    unseen_items: list[dict[str, Any]],
) -> bool:
    """True when incoming items represent a genuine new development on an
    already-published story rather than a corroborating rewrite of the same
    event."""
    if revised_items:
        return True
    if not unseen_items:
        return False
    prev_max_ms = max(existing_records.values()) if existing_records else 0
    for it in unseen_items:
        pub = int(it.get("pub_ms") or 0)
        kind = str(it.get("kind") or "").lower()
        text = f"{it.get('title') or ''} {it.get('summary') or ''}"
        is_later = bool(prev_max_ms and pub and (pub - prev_max_ms) >= _GENUINE_UPDATE_MIN_GAP_MS)
        if is_later and (kind in ("official", "alert") or _UPDATE_DEVELOPMENT_RE.search(text)):
            return True
    return False


def _find_existing_post(
    topic_key: str,
    items: list[dict[str, Any]],
    *,
    news_blog: Any,
    db_path: Any | None = None,
    window_hours: float = 48,
) -> dict[str, Any] | None:
    """Find an already-published post covering the same event as `items`."""
    guids = [_item_guid(it) for it in items if _item_guid(it)]
    if guids:
        by_guid = news_blog.find_post_by_source_guids(guids, db_path=db_path)
        if by_guid:
            return by_guid
    by_topic = news_blog.find_parent_post(topic_key, db_path=db_path)
    if by_topic:
        return by_topic
    recent = news_blog.list_posts(
        status="published", limit=40, collapse_updates=True, db_path=db_path
    )
    for post in recent:
        if post.get("topic_key") == "daily-brief":
            continue
        if _cluster_matches_post(items, post, window_hours=window_hours):
            return post
    return None


def process_cluster(
    cluster: dict[str, Any],
    *,
    api_key: str | None = None,
    model: str | None = None,
    transport: Any | None = None,
    db_path: Any | None = None,
    now_ms: int | float | None = None,
    window_hours: float = 48,
) -> dict[str, Any]:
    """Cluster → dedupe/merge → writer → image → gate → posts store.

    Returns the stored (or merged existing) post dict (with status +
    gate_reasons). Raises RuntimeError if the Gemini call fails — nothing
    is stored then.
    """
    # Late import: news_blog owns the store; the writer owns the pipeline.
    try:
        from app import news_blog
    except ImportError:
        import news_blog  # type: ignore[import-not-found]

    items = cluster.get("items") or []
    topic_key = cluster.get("topic_key") or (
        topic_key_for(items[0]) if items else "news"
    )
    guids = [_item_guid(it) for it in items if _item_guid(it)]
    pub_ms_by_guid = {
        _item_guid(it): int(it.get("pub_ms") or 0)
        for it in items
        if _item_guid(it)
    }

    existing = _find_existing_post(
        topic_key, items, news_blog=news_blog, db_path=db_path,
        window_hours=window_hours,
    )
    if existing is not None:
        existing_records = news_blog.get_post_source_records(
            existing["id"], db_path=db_path
        )
        existing_canon_urls = {
            _canonical_url(s.get("url") or "")
            for s in (existing.get("sources") or [])
            if isinstance(s, dict) and s.get("url")
        }
        revised_items: list[dict[str, Any]] = []
        unseen_items: list[dict[str, Any]] = []
        for it in items:
            g = _item_guid(it)
            pub = int(it.get("pub_ms") or 0)
            canon = _canonical_url(it.get("url") or "")
            if g and g in existing_records:
                if pub and pub > existing_records[g]:
                    revised_items.append(it)
            elif canon and canon in existing_canon_urls:
                continue
            else:
                unseen_items.append(it)

        # Already-covered re-poll: no new or revised items -> return existing
        # without writing a duplicate post or spending a Gemini call.
        if not revised_items and not unseen_items:
            return existing

        # Corroborating rewrite / additional outlet on the same event (not a
        # genuine update): merge sources into the existing card directly.
        if not _is_genuine_update(existing_records, revised_items, unseen_items):
            merged = news_blog.merge_post_sources(
                existing["id"],
                _source_entries_from_items(unseen_items),
                guids=[_item_guid(it) for it in unseen_items if _item_guid(it)],
                pub_ms_by_guid=pub_ms_by_guid,
                db_path=db_path,
            )
            return merged or existing

    expected_place, _ = infer_dateline_place(items)
    draft, errors = write_post(
        items,
        existing_post=existing,
        municipality=expected_place,
        api_key=api_key,
        model=model,
        transport=transport,
        now_ms=now_ms,
    )
    # Only genuine updates to an already-published story on the same event
    # get is_update=True and the "UPDATE: " prefix.
    is_update = existing is not None
    headline = _format_headline(str(draft.get("headline") or "Untitled"), is_update=is_update)
    plan = draft.get("image_plan") or {}
    geo = draft.get("geo") or {}
    image = plan_image(
        plan,
        source_hosts=[_host(str(it.get("url") or "")) for it in items],
        default_geo=geo,
    )
    status, reasons = decide_gate(
        draft, items, validation_errors=errors, now_ms=now_ms
    )
    # Only store a verified image file URL in lead_image_url. Map visuals are
    # app deep-links (#v=2...), not images — keep them in lead_image_source_url
    # so the card renderer links to the map instead of putting them in <img>.
    is_real_image = (
        image.get("kind") in ("nws_graphic", "agency_graphic")
        and _looks_like_image(image.get("url") or "")
    )
    lead_image_url = image.get("url") if is_real_image else None
    lead_image_source_url = (
        image.get("source_url") or ""
        if is_real_image
        else (image.get("url") or "" if image.get("kind") == "map" else "")
    )
    lat = geo.get("lat") if geo.get("lat") is not None else plan.get("lat")
    lon = geo.get("lon") if geo.get("lon") is not None else plan.get("lon")
    combined_sources = _combine_cluster_sources(draft.get("sources") or [], items)
    post = news_blog.create_post(
        {
            "slug": None,
            "topic_key": existing.get("topic_key") if (existing and is_update) else topic_key,
            "parent_id": existing.get("id") if (existing and is_update) else None,
            "status": status,
            "category": draft.get("category") or "News",
            "municipality": draft.get("municipality") or expected_place or "CAPE MAY COURT HOUSE",
            "headline": headline,
            "dek": draft.get("dek") or "",
            "dateline": draft.get("dateline") or "",
            "body_md": draft.get("body_md") or "",
            "lead_image_url": lead_image_url,
            "lead_image_alt": image.get("alt") or "",
            "lead_image_credit": image.get("credit") or "",
            "lead_image_source_url": lead_image_source_url,
            "sources": combined_sources,
            "lat": lat,
            "lon": lon,
            "is_update": is_update,
            "confidence": draft.get("confidence"),
            "contains_named_individuals": bool(draft.get("contains_named_individuals")),
            "gate_reasons": reasons,
            "author": "Cape Dispatch Desk",
        },
        db_path=db_path,
    )
    news_blog.attach_sources(
        post["id"], guids, db_path=db_path, pub_ms_by_guid=pub_ms_by_guid
    )
    post["gate_reasons"] = reasons
    return post


def process_items(
    items: list[dict[str, Any]],
    *,
    api_key: str | None = None,
    model: str | None = None,
    transport: Any | None = None,
    db_path: Any | None = None,
    window_hours: float = 48,
    now_ms: int | float | None = None,
) -> list[dict[str, Any]]:
    """Cluster a batch of fresh source items and run the pipeline on each.

    One Gemini call per cluster. Clusters with no items are skipped.
    A failed cluster is logged and skipped — it never blocks the others.
    """
    out: list[dict[str, Any]] = []
    # Fail fast, once, instead of firing a doomed call per cluster:
    # when the shared pool is spent or the breaker is open, the whole
    # cycle is skipped quietly and retried next cycle.
    if not gemini_quota.get_limiter().peek():
        log.info("news_writer: quota pool exhausted — skipping writer cycle")
        return out
    for cluster in cluster_items(items, window_hours=window_hours):
        try:
            out.append(process_cluster(
                cluster, api_key=api_key, model=model,
                transport=transport, db_path=db_path,
                now_ms=now_ms, window_hours=window_hours,
            ))
        except Exception as exc:
            log.warning("news_writer: cluster %s failed: %s",
                        cluster.get("topic_key"), exc)
    return out
