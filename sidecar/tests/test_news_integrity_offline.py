"""Offline regression + fixture-replay tests for /news integrity repairs 1–3.

Covers:
  1. Dedupe & clustering:
     - Batch fixture replay of the Dec 21, 2026 live duplicate pattern
       (6 Wildwood Crest pier items, 4 Christmas Eve storm items,
       4 Cape May holiday sing-along items, plus 4 distinct stories) yields
       ONE card per story with the combined source count, while genuinely
       distinct stories stay separate.
     - Re-polling the same items across writer cycles is a no-op (zero
       duplicate cards, zero wasted LLM calls).
     - Incremental/sequential arrival of corroborating rewrites merges
       sources into the existing card without creating duplicate UPDATE cards.
     - Genuine updates (e.g. revised official NWS alert) still thread cleanly
       and collapse to one card on /news.
  2. Headline template:
     - No glued "Updated" suffix anywhere on /news cards (even for genuine
       updates or legacy is_update=True rows).
     - "UPDATE:" prefix appears ONLY when the post genuinely updates a
       previously published story on the same event; brand-new stories get
       plain headlines even if the model returns is_update=True or "UPDATE:".
  3. Date, future-event framing, and dateline-place guards:
     - (a) Dateline date is derived from source items and never later than
       write time; a Dec. 24, 2026 candidate on Dec. 21, 2026 is rejected /
       regenerated and never published.
     - (b) Deterministic guard (PR #138 pattern) rejects text framing a
       future-dated named event ("Christmas Eve storm system", "Dec. 24
       storm") as already cleared/passed/happened, while allowing genuine
       forecast framing and pre-holiday seasonal events (Christmas sing-along).
     - (c) Dateline place is the story's own location (e.g. SEATTLE for a
       Seattle airport ground stop, WILDWOOD CREST for a pier story);
       CAPE MAY COURT HOUSE is used only for Cape May County stories.
"""
from __future__ import annotations

from datetime import date, datetime
from html.parser import HTMLParser
import json
import re
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import gemini_quota, news_blog, news_writer  # noqa: E402

EST = ZoneInfo("America/New_York")
DEC21_MS = int(datetime(2026, 12, 21, 10, 40, tzinfo=EST).timestamp() * 1000)


class _CardHeadingInspector(HTMLParser):
    """Collect text inside every <article class="card"> <h2> and <p class="meta"> on /news."""

    def __init__(self):
        super().__init__()
        self.headings: list[str] = []
        self.metas: list[str] = []
        self._in_card = False
        self._in_h2 = False
        self._in_meta = False
        self._buf: list[str] = []

    def handle_starttag(self, tag, attrs):
        attr = dict(attrs)
        classes = (attr.get("class") or "").split()
        if tag == "article" and "card" in classes:
            self._in_card = True
        elif self._in_card and tag == "h2":
            self._in_h2 = True
            self._buf = []
        elif self._in_card and tag == "p" and "meta" in classes:
            self._in_meta = True
            self._buf = []

    def handle_data(self, data):
        if self._in_h2 or self._in_meta:
            self._buf.append(data)

    def handle_endtag(self, tag):
        if tag == "article" and self._in_card:
            self._in_card = False
        elif tag == "h2" and self._in_h2:
            self.headings.append("".join(self._buf))
            self._in_h2 = False
        elif tag == "p" and self._in_meta:
            self.metas.append("".join(self._buf))
            self._in_meta = False


def _inspect_cards(html_text: str) -> _CardHeadingInspector:
    p = _CardHeadingInspector()
    p.feed(html_text)
    return p


class _StubResp:
    def __init__(self, text: str):
        self.text = text
        self.status_code = 200

    def raise_for_status(self):
        pass

    def json(self):
        return {"candidates": [{"content": {"parts": [{"text": self.text}]}}]}


def _transport_for(*drafts):
    queue = [json.dumps(d) for d in drafts]
    calls = []

    def send(url, payload, headers, timeout):
        calls.append({"url": url, "payload": payload})
        return _StubResp(queue.pop(0) if queue else "{}")

    send.calls = calls
    return send


def _routing_transport(draft_fn):
    """Stub Gemini transport that chooses a draft dynamically from the prompt."""
    calls = []

    def send(url, payload, headers, timeout):
        prompt = payload["contents"][0]["parts"][0]["text"]
        calls.append(prompt)
        return _StubResp(json.dumps(draft_fn(prompt, len(calls))))

    send.calls = calls
    return send


def _isolate(monkeypatch, tmp_path):
    gemini_quota.reset_limiter()
    db = tmp_path / "news.db"
    monkeypatch.setattr(news_blog, "DB_PATH", db)
    return db


# ------------------------------------------------------------------ fixtures

def _pier_items() -> list[dict]:
    base = DEC21_MS - 3 * 3600 * 1000
    specs = [
        (
            "pier-1", "herald", "Cape May County Herald",
            "Wildwood Crest moves forward with Sunset Lake fishing pier project",
            "Wildwood Crest borough commissioners voted to advance engineering work on the Sunset Lake fishing pier reconstruction.",
            "https://capemaycountyherald.com/wildwood-crest-fishing-pier-1",
        ),
        (
            "pier-2", "capemay_scanner", "Cape May Scanner",
            "New Sunset Lake fishing pier plans advance in Wildwood Crest",
            "Borough officials in Wildwood Crest approved next steps for the reconstructed Sunset Lake fishing pier.",
            "https://capemayscanner.com/wildwood-crest-pier-plans",
        ),
        (
            "pier-3", "gnews_wildwood", "Wildwood Video Archive",
            "Wildwood Crest approves design phase for Sunset Lake pier",
            "The proposed fishing pier along Sunset Lake in Wildwood Crest cleared a key design milestone this week.",
            "https://wildwoodvideoarchive.com/crest-sunset-lake-pier",
        ),
        (
            "pier-4", "gnews_pressofac", "Press of Atlantic City",
            "Fishing pier overhaul progresses along Sunset Lake in Wildwood Crest",
            "Wildwood Crest officials are moving ahead with funding and design for a revamped Sunset Lake fishing pier.",
            "https://pressofatlanticcity.com/wildwood-crest-fishing-pier",
        ),
        (
            "pier-5", "nj1015", "NJ 101.5",
            "Crest commissioners back Sunset Lake fishing pier rebuild",
            "Wildwood Crest leaders signed off on updated plans for the popular Sunset Lake fishing pier.",
            "https://nj1015.com/wildwood-crest-sunset-lake-pier",
        ),
        (
            "pier-6", "gnews_capemay", "Shore News Network",
            "Public briefed as Wildwood Crest fishing pier work takes next step",
            "Wildwood Crest borough engineers outlined the construction timeline for the Sunset Lake fishing pier.",
            "https://shorenewsnetwork.com/wildwood-crest-pier-update",
        ),
    ]
    return [
        {
            "id": sid, "source_id": src_id, "source_name": src_name,
            "kind": "media", "title": title, "url": url, "summary": summary,
            "publisher": src_name,
            "published": "2026-12-21T08:00:00-05:00",
            "pub_ms": base + i * 600_000,
        }
        for i, (sid, src_id, src_name, title, summary, url) in enumerate(specs)
    ]


def _storm_items() -> list[dict]:
    base = DEC21_MS - 2 * 3600 * 1000
    specs = [
        (
            "storm-1", "nws_mt_holly_alerts", "NWS Mount Holly", "official",
            "Forecasters track potential Christmas Eve storm system for Cape May County",
            "The National Weather Service in Mount Holly says a coastal storm could bring snow and gusty winds to Cape May County on Dec. 24.",
            "https://weather.gov/phi/christmas-eve-storm-1",
        ),
        (
            "storm-2", "gnews_6abc_capemay", "6abc", "media",
            "Christmas Eve winter storm threat watched along Jersey Shore",
            "Meteorologists are monitoring a developing winter storm system that may reach Cape May County and coastal South Jersey on Christmas Eve.",
            "https://6abc.com/christmas-eve-storm-jersey-shore",
        ),
        (
            "storm-3", "fox29", "FOX 29", "media",
            "Potential Christmas Eve storm could bring snow and wind to Wildwood",
            "A developing storm system is forecast to approach Wildwood and Cape May County on Dec. 24 with possible snow and brisk winds.",
            "https://fox29.com/christmas-eve-storm-wildwood",
        ),
        (
            "storm-4", "capemay_scanner", "Cape May Scanner", "media",
            "Holiday storm system eyed for Cape May County ahead of Christmas Eve",
            "Local forecasters urge Cape May County residents to watch updates on the potential Christmas Eve coastal storm.",
            "https://capemayscanner.com/christmas-eve-storm-watch",
        ),
    ]
    return [
        {
            "id": sid, "source_id": src_id, "source_name": src_name,
            "kind": kind, "title": title, "url": url, "summary": summary,
            "publisher": src_name,
            "published": "2026-12-21T09:00:00-05:00",
            "pub_ms": base + i * 600_000,
        }
        for i, (sid, src_id, src_name, kind, title, summary, url) in enumerate(specs)
    ]


def _singalong_items() -> list[dict]:
    base = DEC21_MS - 4 * 3600 * 1000
    specs = [
        (
            "sing-1", "herald", "Cape May County Herald",
            "Annual holiday sing-along returns to Cape May Convention Hall",
            "Residents and visitors will gather at Cape May Convention Hall for the free annual community holiday sing-along.",
            "https://capemaycountyherald.com/cape-may-holiday-sing-along",
        ),
        (
            "sing-2", "gnews_capemay", "Cape May Star and Wave",
            "Cape May hosts Christmas sing-along at Convention Hall",
            "The annual community holiday sing-along brings carols and seasonal music back to Cape May Convention Hall.",
            "https://capemaystarandwave.com/christmas-sing-along-convention-hall",
        ),
        (
            "sing-3", "capemay_scanner", "Cape May Scanner",
            "Community holiday sing-along scheduled at Cape May Convention Hall",
            "Organizers invite families to Cape May Convention Hall for the traditional holiday sing-along concert.",
            "https://capemayscanner.com/cape-may-sing-along",
        ),
        (
            "sing-4", "nj1015", "NJ 101.5",
            "Free Christmas carol sing-along set for Convention Hall in Cape May",
            "Cape May Convention Hall will host its popular annual holiday sing-along with live accompaniment.",
            "https://nj1015.com/cape-may-convention-hall-sing-along",
        ),
    ]
    return [
        {
            "id": sid, "source_id": src_id, "source_name": src_name,
            "kind": "media", "title": title, "url": url, "summary": summary,
            "publisher": src_name,
            "published": "2026-12-21T07:30:00-05:00",
            "pub_ms": base + i * 600_000,
        }
        for i, (sid, src_id, src_name, title, summary, url) in enumerate(specs)
    ]


def _seattle_item() -> dict:
    return {
        "id": "faa-sea-1",
        "source_id": "gnews_faa_groundstop",
        "source_name": "Google News FAA",
        "kind": "media",
        "title": "FAA issues ground stop at Seattle-Tacoma International Airport",
        "url": "https://news.example.com/faa-ground-stop-seatac",
        "summary": (
            "The Federal Aviation Administration ordered a ground stop at "
            "Seattle-Tacoma International Airport (SEA) Monday morning due to "
            "low cloud ceilings, causing departure delays that may ripple to "
            "Cape May County travelers connecting through East Coast hubs."
        ),
        "publisher": "Reuters",
        "published": "2026-12-21T09:15:00-05:00",
        "pub_ms": DEC21_MS - 3600 * 1000,
    }


def _distinct_items() -> list[dict]:
    """Genuinely distinct stories — including same-town neighbors that must
    NOT merge with pier, storm, or sing-along."""
    return [
        {
            "id": "budget-wc-1",
            "source_id": "herald",
            "source_name": "Cape May County Herald",
            "kind": "media",
            "title": "Wildwood Crest introduces 2027 municipal budget and beach tag rates",
            "url": "https://capemaycountyherald.com/wildwood-crest-2027-budget",
            "summary": "Wildwood Crest officials introduced the 2027 municipal budget keeping tax rates flat.",
            "publisher": "Cape May County Herald",
            "published": "2026-12-21T08:30:00-05:00",
            "pub_ms": DEC21_MS - 2 * 3600 * 1000,
        },
        {
            "id": "ferry-cm-1",
            "source_id": "county_news",
            "source_name": "Cape May County News",
            "kind": "official",
            "title": "Cape May ferry adjusts winter crossing schedule for January",
            "url": "https://capemaycountynj.gov/ferry-winter-schedule",
            "summary": "The Cape May-Lewes Ferry announced revised winter departure times starting next month.",
            "publisher": "Cape May County",
            "published": "2026-12-21T08:45:00-05:00",
            "pub_ms": DEC21_MS - 2 * 3600 * 1000,
        },
        {
            "id": "freeze-cmc-1",
            "source_id": "nws_mt_holly_alerts",
            "source_name": "NWS Mount Holly",
            "kind": "official",
            "title": "Freeze Warning issued for Cape May County tonight",
            "url": "https://api.weather.gov/alerts/urn:oid:freeze-dec21",
            "summary": "A Freeze Warning is in effect for Cape May County overnight with lows dropping into the mid 20s.",
            "publisher": "National Weather Service",
            "published": "2026-12-21T09:00:00-05:00",
            "pub_ms": DEC21_MS - 90 * 60 * 1000,
        },
        _seattle_item(),
    ]


def _make_clean_draft(
    *,
    headline: str,
    place: str,
    dateline_date: str = "Dec. 21, 2026",
    body_lede: str,
    body_p2: str,
    category: str = "News",
    sources: list[dict],
    is_update: bool = False,
) -> dict:
    dateline = f"{place}, {dateline_date} —"
    src_text = "; ".join(f"{s['name']} ({s['url']})" for s in sources)
    body = f"{dateline} {body_lede}\n\n{body_p2}\n\nSources: {src_text}."
    return {
        "headline": headline,
        "dek": body_lede[:90],
        "dateline": dateline,
        "body_md": body,
        "category": category,
        "municipality": place,
        "geo": {"lat": 38.97, "lon": -74.84} if place != "SEATTLE" else None,
        "sources": sources,
        "image_plan": {"kind": "none", "url": None, "lat": None, "lon": None,
                       "zoom": None, "label": "", "alt": ""},
        "contains_named_individuals": False,
        "is_update": is_update,
        "confidence": 0.9,
    }


def _fixture_draft_router(prompt: str, _call_idx: int) -> dict:
    """Return a realistic LLM draft (deliberately listing only 1 source in
    draft['sources'] to verify that process_cluster merges every clustered
    item into the card's source count)."""
    marker = "Source material"
    src_section = prompt.split(marker, 1)[1] if marker in prompt else prompt
    low = src_section.lower()
    if "seattle-tacoma" in low:
        return _make_clean_draft(
            headline="FAA ground stop delays flights at Seattle-Tacoma Airport",
            place="SEATTLE",
            body_lede="Federal aviation regulators paused departures at Seattle-Tacoma International Airport Monday morning because of low ceilings, according to Reuters.",
            body_p2="Google News FAA reports indicate the traffic halt could create connecting delays for East Coast passengers.",
            category="Aviation",
            sources=[{"name": "Google News FAA", "url": "https://news.example.com/faa-ground-stop-seatac", "kind": "media"}],
        )
    if "fishing pier" in low or "sunset lake" in low:
        return _make_clean_draft(
            # Deliberately include spurious is_update=True + "UPDATE:" to verify
            # Repair 2 strips them on a brand-new story!
            headline="UPDATE: Wildwood Crest advances Sunset Lake fishing pier rebuild",
            place="WILDWOOD CREST",
            body_lede="Wildwood Crest commissioners advanced design and engineering plans for the Sunset Lake fishing pier reconstruction, according to the Cape May County Herald.",
            body_p2="Borough leaders outlined funding and construction milestones for the waterfront structure, Cape May Scanner reports.",
            category="Community",
            sources=[{"name": "Cape May County Herald", "url": "https://capemaycountyherald.com/wildwood-crest-fishing-pier-1", "kind": "media"}],
            is_update=True,
        )
    if "christmas eve" in low and "storm" in low:
        return _make_clean_draft(
            headline="Forecasters track potential Christmas Eve storm for Cape May County",
            place="CAPE MAY COURT HOUSE",
            body_lede="Forecasters are monitoring a developing Christmas Eve storm system that could bring snow and brisk winds to Cape May County on Dec. 24, according to NWS Mount Holly.",
            body_p2="The National Weather Service says the coastal system's track remains under watch ahead of the holiday.",
            category="Weather",
            sources=[{"name": "NWS Mount Holly", "url": "https://weather.gov/phi/christmas-eve-storm-1", "kind": "official"}],
        )
    if "sing-along" in low:
        return _make_clean_draft(
            headline="Annual holiday sing-along returns to Cape May Convention Hall",
            place="CAPE MAY",
            body_lede="Cape May Convention Hall will host the community's free annual holiday sing-along with seasonal music and carols, according to the Cape May County Herald.",
            body_p2="Organizers announced the gathering is open to residents and visiting families, Cape May Scanner reports.",
            category="Community",
            sources=[{"name": "Cape May County Herald", "url": "https://capemaycountyherald.com/cape-may-holiday-sing-along", "kind": "media"}],
        )
    if "municipal budget" in low:
        return _make_clean_draft(
            headline="Wildwood Crest introduces 2027 municipal budget",
            place="WILDWOOD CREST",
            body_lede="Wildwood Crest officials introduced the borough's 2027 municipal budget with steady local tax rates, according to the Cape May County Herald.",
            body_p2="Commissioners also reviewed seasonal beach tag pricing during the session, the Herald reports.",
            category="Government",
            sources=[{"name": "Cape May County Herald", "url": "https://capemaycountyherald.com/wildwood-crest-2027-budget", "kind": "media"}],
        )
    if "ferry" in low:
        return _make_clean_draft(
            headline="Cape May-Lewes Ferry sets revised January winter schedule",
            place="CAPE MAY",
            body_lede="The Cape May-Lewes Ferry announced updated winter crossing departure times taking effect in January, according to Cape May County News.",
            body_p2="Ferry operators advised passengers to check seasonal sailing hours before traveling, county officials said.",
            category="Marine",
            sources=[{"name": "Cape May County News", "url": "https://capemaycountynj.gov/ferry-winter-schedule", "kind": "official"}],
        )
    return _make_clean_draft(
        headline="Freeze Warning covers Cape May County overnight",
        place="CAPE MAY COURT HOUSE",
        body_lede="The National Weather Service in Mount Holly issued a Freeze Warning for Cape May County overnight with temperatures falling into the mid-20s.",
        body_p2="Forecasters advised property owners to protect tender vegetation and exposed pipes, NWS Mount Holly says.",
        category="Weather",
        sources=[{"name": "NWS Mount Holly", "url": "https://api.weather.gov/alerts/urn:oid:freeze-dec21", "kind": "official"}],
    )


# ------------------------------------------------------------------ Repair 1: fixture replay & dedupe

def test_fixture_replay_merges_pier_storm_singalong_into_one_card_each(monkeypatch, tmp_path):
    """Acceptance replay: 6 pier + 4 storm + 4 sing-along + 4 distinct items
    yields 7 cards total (1 per story), combined source counts (6, 4, 4, 1x4),
    plain headlines (no UPDATE:, no glued Updated), and zero duplicate cards
    when re-polled on subsequent cycles.
    """
    db = _isolate(monkeypatch, tmp_path)
    fixture = _pier_items() + _storm_items() + _singalong_items() + _distinct_items()

    clusters = news_writer.cluster_items(fixture)
    assert len(clusters) == 7, [
        (c["topic_key"], len(c["items"])) for c in clusters
    ]
    sizes = sorted(len(c["items"]) for c in clusters)
    assert sizes == [1, 1, 1, 1, 4, 4, 6], sizes

    transport = _routing_transport(_fixture_draft_router)
    written = news_writer.process_items(
        fixture, api_key="test-key", transport=transport,
        db_path=db, now_ms=DEC21_MS,
    )
    assert len(written) == 7
    assert all(p["status"] == "published" for p in written), [
        (p["headline"], p["status"], p["gate_reasons"]) for p in written
    ]
    calls_after_first = len(transport.calls)
    assert calls_after_first == 7

    # Re-polling the exact same 18 items (5-min _writer_loop cycle) must NOT
    # write duplicate cards or call Gemini again.
    repoll = news_writer.process_items(
        fixture, api_key="test-key", transport=transport,
        db_path=db, now_ms=DEC21_MS + 300_000,
    )
    assert len(repoll) == 7
    assert len(transport.calls) == calls_after_first

    published = news_blog.list_posts(status="published", limit=50, db_path=db)
    assert len(published) == 7

    by_hl = {p["headline"]: p for p in published}
    pier = next(p for hl, p in by_hl.items() if "pier" in hl.lower())
    storm = next(p for hl, p in by_hl.items() if "christmas eve storm" in hl.lower())
    sing = next(p for hl, p in by_hl.items() if "sing-along" in hl.lower())
    seattle = next(p for hl, p in by_hl.items() if "seattle" in hl.lower())

    assert len(pier["sources"]) == 6
    assert len(storm["sources"]) == 4
    assert len(sing["sources"]) == 4
    assert len(seattle["sources"]) == 1
    assert seattle["municipality"] == "SEATTLE"
    assert seattle["dateline"].startswith("SEATTLE, Dec. 21, 2026 —")

    # Render /news HTML and verify cards, source counts, and clean headlines.
    html_text = news_blog.news_list().body.decode()
    insp = _inspect_cards(html_text)
    assert len(insp.headings) == 7
    for h in insp.headings:
        assert not h.startswith("UPDATE:"), f"unexpected UPDATE prefix on new story: {h!r}"
        assert not re.search(r"[A-Za-z0-9]Updated\b", h), f"glued Updated suffix: {h!r}"
    assert any("6 source(s)" in m for m in insp.metas), insp.metas
    assert sum(1 for m in insp.metas if "4 source(s)" in m) == 2, insp.metas


def test_incremental_corroborating_rewrites_merge_into_single_card(monkeypatch, tmp_path):
    """When the 6 Wildwood Crest pier items arrive one per poll cycle across
    separate process_items calls, they merge into ONE card with 6 sources and
    never spawn duplicate UPDATE cards."""
    db = _isolate(monkeypatch, tmp_path)
    pier = _pier_items()
    transport = _routing_transport(_fixture_draft_router)

    first = news_writer.process_items(
        [pier[0]], api_key="test-key", transport=transport,
        db_path=db, now_ms=DEC21_MS,
    )
    assert len(first) == 1
    assert first[0]["is_update"] is False
    assert not first[0]["headline"].startswith("UPDATE:")
    assert len(first[0]["sources"]) == 1
    assert len(transport.calls) == 1

    for idx, item in enumerate(pier[1:], start=2):
        res = news_writer.process_items(
            [item], api_key="test-key", transport=transport,
            db_path=db, now_ms=DEC21_MS + idx * 300_000,
        )
        assert len(res) == 1
        assert res[0]["id"] == first[0]["id"]
        assert len(res[0]["sources"]) == idx

    # Still exactly 1 row in news_posts, 6 merged sources, 1 Gemini call total.
    posts = news_blog.list_posts(status="published", db_path=db)
    assert len(posts) == 1
    assert len(posts[0]["sources"]) == 6
    assert posts[0]["is_update"] is False
    assert not posts[0]["headline"].startswith("UPDATE:")
    assert len(transport.calls) == 1


# ------------------------------------------------------------------ Repair 2: headline template

def test_news_cards_never_render_glued_updated_suffix(monkeypatch, tmp_path):
    """Neither a brand-new post, a genuine UPDATE post, nor a legacy DB row
    with is_update=True may ever render 'Updated' glued onto the headline."""
    db = _isolate(monkeypatch, tmp_path)
    news_blog.create_post(
        {
            "status": "published",
            "category": "Weather",
            "municipality": "CAPE MAY COURT HOUSE",
            "headline": "UPDATE: Freeze Warning extended into Sunday",
            "dek": "Warning extended by six hours.",
            "dateline": "CAPE MAY COURT HOUSE, Dec. 21, 2026 —",
            "is_update": True,
            "sources": [{"name": "NWS", "url": "https://weather.gov/phi/", "kind": "official"}],
        },
        db_path=db,
    )
    news_blog.create_post(
        {
            "status": "published",
            "category": "Community",
            "municipality": "WILDWOOD CREST",
            "headline": "Wildwood Crest advances fishing pier plan",
            "dek": "Design work approved.",
            "dateline": "WILDWOOD CREST, Dec. 21, 2026 —",
            "is_update": False,
            "sources": [{"name": "Herald", "url": "https://herald.example/1", "kind": "media"}],
        },
        db_path=db,
    )
    html_text = news_blog.news_list().body.decode()
    assert '<span class="badge">Updated</span>' not in html_text
    insp = _inspect_cards(html_text)
    assert "UPDATE: Freeze Warning extended into Sunday" in insp.headings
    assert "Wildwood Crest advances fishing pier plan" in insp.headings
    for h in insp.headings:
        assert "Updated" not in h, f"unexpected 'Updated' suffix in {h!r}"


def test_update_prefix_only_for_genuine_updates_and_collapses_on_news_list(monkeypatch, tmp_path):
    """A genuine update attaches UPDATE: and collapses with its parent into
    ONE card on /news; a brand-new story strips spurious UPDATE: / Updated."""
    db = _isolate(monkeypatch, tmp_path)
    nws_initial = {
        "id": "nws-adv-1",
        "source_id": "nws_mt_holly_alerts",
        "source_name": "NWS Mount Holly",
        "kind": "official",
        "title": "Freeze Warning — Cape May County",
        "url": "https://api.weather.gov/alerts/urn:oid:freeze-dec21-a",
        "summary": "Freeze Warning in effect for Cape May County overnight.",
        "publisher": "National Weather Service",
        "published": "2026-12-21T06:00:00-05:00",
        "pub_ms": DEC21_MS - 4 * 3600 * 1000,
    }
    nws_extended = dict(
        nws_initial,
        summary="Freeze Warning extended through Tuesday morning for Cape May County.",
        published="2026-12-21T10:00:00-05:00",
        pub_ms=DEC21_MS,
    )
    initial_draft = _make_clean_draft(
        headline="UPDATE: Freeze Warning covers Cape May CountyUpdated",
        place="CAPE MAY COURT HOUSE",
        body_lede="The National Weather Service in Mount Holly issued a Freeze Warning for Cape May County overnight.",
        body_p2="Forecasters advised protecting pipes and plants, according to NWS Mount Holly.",
        category="Weather",
        sources=[{"name": "NWS Mount Holly", "url": nws_initial["url"], "kind": "official"}],
        is_update=True,
    )
    update_draft = _make_clean_draft(
        headline="Freeze Warning extended into Tuesday",
        place="CAPE MAY COURT HOUSE",
        body_lede="The National Weather Service in Mount Holly announced the Cape May County Freeze Warning now runs through Tuesday morning.",
        body_p2="Cold temperatures are expected to persist overnight, NWS Mount Holly says.",
        category="Weather",
        sources=[{"name": "NWS Mount Holly", "url": nws_extended["url"], "kind": "official"}],
        is_update=True,
    )
    transport = _transport_for(initial_draft, update_draft)

    first = news_writer.process_items(
        [nws_initial], api_key="test-key", transport=transport,
        db_path=db, now_ms=DEC21_MS,
    )
    assert len(first) == 1
    assert first[0]["is_update"] is False
    assert first[0]["headline"] == "Freeze Warning covers Cape May County"

    second = news_writer.process_items(
        [nws_extended], api_key="test-key", transport=transport,
        db_path=db, now_ms=DEC21_MS,
    )
    assert len(second) == 1
    assert second[0]["is_update"] is True
    assert second[0]["parent_id"] == first[0]["id"]
    assert second[0]["headline"] == "UPDATE: Freeze Warning extended into Tuesday"

    # /news collapses parent + update into ONE card with no glued suffix.
    html_text = news_blog.news_list().body.decode()
    insp = _inspect_cards(html_text)
    assert len(insp.headings) == 1
    assert insp.headings[0] == "UPDATE: Freeze Warning extended into Tuesday"


# ------------------------------------------------------------------ Repair 3(a): future dateline guard

def test_future_dec24_dateline_rejected_and_never_published_on_dec21(monkeypatch, tmp_path):
    """On Dec. 21, 2026, a candidate datelined Dec. 24, 2026 (even if a source
    carries a bogus future date) is rejected by validation & gate and NEVER
    published; if regeneration fixes the dateline to Dec. 21, it publishes."""
    db = _isolate(monkeypatch, tmp_path)
    dec24_source = {
        "id": "storm-future-src",
        "source_id": "nws_mt_holly_alerts",
        "source_name": "NWS Mount Holly",
        "kind": "official",
        "title": "Christmas Eve storm outlook for Cape May County",
        "url": "https://weather.gov/phi/christmas-eve-outlook",
        "summary": "Forecasters are watching a potential coastal storm for Cape May County on Dec. 24.",
        "publisher": "National Weather Service",
        "published": "2026-12-24T12:00:00-05:00",
        "pub_ms": int(datetime(2026, 12, 24, 12, 0, tzinfo=EST).timestamp() * 1000),
    }
    # Source date derivation clamps future source timestamps to write_date (Dec 21).
    assert news_writer.source_dateline_date([dec24_source], now_ms=DEC21_MS) == date(2026, 12, 21)

    bad_dec24_draft = _make_clean_draft(
        headline="Forecasters track potential Christmas Eve storm for Cape May County",
        place="CAPE MAY COURT HOUSE",
        dateline_date="Dec. 24, 2026",
        body_lede="Forecasters are monitoring a potential coastal storm that could affect Cape May County on Christmas Eve, according to NWS Mount Holly.",
        body_p2="The National Weather Service says residents should monitor forecast updates.",
        category="Weather",
        sources=[{"name": "NWS Mount Holly", "url": dec24_source["url"], "kind": "official"}],
    )

    # 1. Direct validation + direct gate both reject the Dec. 24 dateline.
    errs = news_writer.validate_post(bad_dec24_draft, [dec24_source], now_ms=DEC21_MS)
    assert any("2026-12-24" in e and "future" in e for e in errs), errs
    gate_status, gate_reasons = news_writer.decide_gate(
        bad_dec24_draft, [dec24_source], now_ms=DEC21_MS
    )
    assert gate_status == "review"
    assert any("2026-12-24" in r for r in gate_reasons), gate_reasons

    # 2. End-to-end: when retry ALSO outputs Dec. 24, it is held in review and
    # NEVER published on /news.
    unfixed = news_writer.process_items(
        [dec24_source],
        api_key="test-key",
        transport=_transport_for(bad_dec24_draft, bad_dec24_draft),
        db_path=db,
        now_ms=DEC21_MS,
    )
    assert len(unfixed) == 1
    assert unfixed[0]["status"] == "review"
    assert news_blog.list_posts(status="published", db_path=db) == []
    assert news_blog.news_article(unfixed[0]["slug"]).status_code == 404

    # 3. End-to-end: when retry fixes the dateline to Dec. 21, it regenerates
    # and publishes cleanly with Dec. 21, 2026.
    good_dec21_draft = _make_clean_draft(
        headline="Forecasters track potential Christmas Eve storm for Cape May County",
        place="CAPE MAY COURT HOUSE",
        dateline_date="Dec. 21, 2026",
        body_lede="Forecasters are monitoring a potential coastal storm that could affect Cape May County on Christmas Eve, according to NWS Mount Holly.",
        body_p2="The National Weather Service says residents should monitor forecast updates.",
        category="Weather",
        sources=[{"name": "NWS Mount Holly", "url": dec24_source["url"], "kind": "official"}],
    )
    db2 = tmp_path / "news2.db"
    monkeypatch.setattr(news_blog, "DB_PATH", db2)
    transport = _transport_for(bad_dec24_draft, good_dec21_draft)
    fixed = news_writer.process_items(
        [dec24_source],
        api_key="test-key",
        transport=transport,
        db_path=db2,
        now_ms=DEC21_MS,
    )
    assert len(fixed) == 1
    assert fixed[0]["status"] == "published"
    assert fixed[0]["dateline"] == "CAPE MAY COURT HOUSE, Dec. 21, 2026 —"
    assert len(transport.calls) == 2  # first rejected, second regenerated


# ------------------------------------------------------------------ Repair 3(b): future-event past framing guard

def test_future_event_past_framing_deterministic_guard():
    """PR #138 deterministic guard: on Dec. 21, 2026, framing Christmas Eve
    (Dec. 24) or any future date as already cleared/passed/happened is caught;
    forecast framing and pre-holiday seasonal events pass."""
    # Bad: headline present-tense completion + body past-tense completion
    bad_cases = [
        ("Christmas Eve storm system clears Cape May County", True),
        ("The Christmas Eve storm system has cleared Cape May County, forecasters said.", False),
        ("The Christmas Eve storm moved offshore early Thursday, leaving wet roads.", False),
        ("Cleanup is underway after the Christmas Eve storm.", False),
        ("Residents assessed damage in the wake of the Christmas Eve storm.", False),
        ("The Dec. 24 storm system passed through South Jersey overnight.", False),
        ("A Christmas Eve storm system tracked along the coast. The storm has cleared the area.", False),
        ("The Christmas Day storm swept through Cape May County.", False),
    ]
    for text, is_hl in bad_cases:
        hits = news_writer.find_future_event_past_framing(
            text, DEC21_MS, is_headline=is_hl
        )
        assert hits, f"expected violation for {text!r}"

    # Good: legitimate forecast framing & pre-holiday seasonal events
    good_cases = [
        ("Forecasters track potential Christmas Eve storm for Cape May County", True),
        ("The National Weather Service says a Christmas Eve storm could bring snow to Cape May County.", False),
        ("Forecasters say the Christmas Eve storm is expected to clear out by Dec. 25.", False),
        ("Officials announced Monday that the Dec. 24 storm may move offshore Thursday night.", False),
        ("Cape May hosts annual Christmas sing-along at Convention Hall", True),
        ("The annual Christmas parade took place in Cape May last weekend.", False),
        ("Thanksgiving weekend brought brisk winds across Cape May County.", False),
    ]
    for text, is_hl in good_cases:
        hits = news_writer.find_future_event_past_framing(
            text, DEC21_MS, is_headline=is_hl
        )
        assert hits == [], f"unexpected false positive for {text!r}: {hits}"

    # Weekday+date mismatch guard (PR #138): Dec. 21, 2026 is Monday, not Wednesday.
    mm = news_writer.find_weekday_date_mismatches(
        "Crews prepared on Wednesday, Dec. 21, 2026 for the holiday week.", DEC21_MS
    )
    assert len(mm) == 1
    assert mm[0]["claimed"] == "Wednesday"
    assert mm[0]["actual"] == "Monday"
    assert news_writer.find_weekday_date_mismatches(
        "Crews prepared on Monday, Dec. 21, 2026 for the holiday week.", DEC21_MS
    ) == []


def test_christmas_eve_storm_as_cleared_is_never_published_on_dec21(monkeypatch, tmp_path):
    """End-to-end: a draft describing the Christmas Eve storm system as
    already cleared on Dec. 21 is rejected by validation and gate."""
    db = _isolate(monkeypatch, tmp_path)
    items = _storm_items()
    bad_draft = _make_clean_draft(
        headline="Christmas Eve storm system clears Cape May County",
        place="CAPE MAY COURT HOUSE",
        dateline_date="Dec. 21, 2026",
        body_lede="The Christmas Eve storm system has cleared Cape May County after bringing snow and gusty winds, according to NWS Mount Holly.",
        body_p2="Forecasters said the storm moved offshore early Thursday.",
        category="Weather",
        sources=[{"name": "NWS Mount Holly", "url": items[0]["url"], "kind": "official"}],
    )
    res = news_writer.process_items(
        items,
        api_key="test-key",
        transport=_transport_for(bad_draft, bad_draft),
        db_path=db,
        now_ms=DEC21_MS,
    )
    assert len(res) == 1
    assert res[0]["status"] == "review"
    assert any("future-event past framing" in r for r in res[0]["gate_reasons"]), res[0]["gate_reasons"]
    assert news_blog.list_posts(status="published", db_path=db) == []


# ------------------------------------------------------------------ Repair 3(c): dateline place (Seattle + county seat rule)

def test_seattle_airport_story_rejects_cape_may_court_house_dateline(monkeypatch, tmp_path):
    """A national Seattle airport story must carry SEATTLE as its dateline
    place, never CAPE MAY COURT HOUSE — even when the summary mentions
    ripples to Cape May County travelers."""
    db = _isolate(monkeypatch, tmp_path)
    seattle = _seattle_item()

    place, is_county = news_writer.infer_dateline_place([seattle])
    assert place == "SEATTLE"
    assert is_county is False

    prompt = news_writer.build_writer_prompt([seattle], now_ms=DEC21_MS)
    assert "SEATTLE" in prompt

    # Bad candidate stamped with county seat must be rejected and never published.
    bad_cmch = _make_clean_draft(
        headline="FAA ground stop delays flights at Seattle-Tacoma Airport",
        place="CAPE MAY COURT HOUSE",
        dateline_date="Dec. 21, 2026",
        body_lede="Federal aviation regulators paused departures at Seattle-Tacoma International Airport Monday morning because of low ceilings, according to Reuters.",
        body_p2="Low visibility prompted departure holds across the Pacific Northwest hub, Google News FAA reports.",
        category="Aviation",
        sources=[{"name": "Google News FAA", "url": seattle["url"], "kind": "media"}],
    )
    errs = news_writer.validate_post(bad_cmch, [seattle], now_ms=DEC21_MS)
    assert any("SEATTLE" in e for e in errs), errs

    # Unfixed retry -> held in review, never published.
    held = news_writer.process_items(
        [seattle],
        api_key="test-key",
        transport=_transport_for(bad_cmch, bad_cmch),
        db_path=db,
        now_ms=DEC21_MS,
    )
    assert len(held) == 1
    assert held[0]["status"] == "review"
    assert news_blog.list_posts(status="published", db_path=db) == []

    # Corrected candidate with SEATTLE dateline -> publishes cleanly.
    good_seattle = _make_clean_draft(
        headline="FAA ground stop delays flights at Seattle-Tacoma Airport",
        place="SEATTLE",
        dateline_date="Dec. 21, 2026",
        body_lede="Federal aviation regulators paused departures at Seattle-Tacoma International Airport Monday morning because of low ceilings, according to Reuters.",
        body_p2="Low visibility prompted departure holds across the Pacific Northwest hub, Google News FAA reports.",
        category="Aviation",
        sources=[{"name": "Google News FAA", "url": seattle["url"], "kind": "media"}],
    )
    db2 = tmp_path / "news_seattle.db"
    monkeypatch.setattr(news_blog, "DB_PATH", db2)
    published = news_writer.process_items(
        [seattle],
        api_key="test-key",
        transport=_transport_for(bad_cmch, good_seattle),
        db_path=db2,
        now_ms=DEC21_MS,
    )
    assert len(published) == 1
    assert published[0]["status"] == "published"
    assert published[0]["municipality"] == "SEATTLE"
    assert published[0]["dateline"] == "SEATTLE, Dec. 21, 2026 —"


def test_county_seat_allowed_for_countywide_only_not_specific_town():
    """CAPE MAY COURT HOUSE is accepted for countywide items and rejected
    when sources name a specific municipality (Wildwood Crest)."""
    pier = _pier_items()[:2]
    place, is_county = news_writer.infer_dateline_place(pier)
    assert place == "WILDWOOD CREST"
    assert is_county is True

    bad_pier_cmch = _make_clean_draft(
        headline="Wildwood Crest advances Sunset Lake fishing pier rebuild",
        place="CAPE MAY COURT HOUSE",
        dateline_date="Dec. 21, 2026",
        body_lede="Wildwood Crest commissioners advanced design work for the Sunset Lake fishing pier, according to the Cape May County Herald.",
        body_p2="Borough leaders reviewed engineering plans, Cape May Scanner reports.",
        category="Community",
        sources=[{"name": "Cape May County Herald", "url": pier[0]["url"], "kind": "media"}],
    )
    errs = news_writer.validate_post(bad_pier_cmch, pier, now_ms=DEC21_MS)
    assert any("WILDWOOD CREST" in e for e in errs), errs

    # Countywide storm (multiple towns / Cape May County) accepts CAPE MAY COURT HOUSE.
    storm = _storm_items()
    s_place, s_county = news_writer.infer_dateline_place(storm)
    assert s_place == "CAPE MAY COURT HOUSE"
    assert s_county is True
    good_storm = _make_clean_draft(
        headline="Forecasters track potential Christmas Eve storm for Cape May County",
        place="CAPE MAY COURT HOUSE",
        dateline_date="Dec. 21, 2026",
        body_lede="Forecasters are monitoring a potential Christmas Eve storm that could bring snow and brisk winds to Cape May County, according to NWS Mount Holly.",
        body_p2="Residents across the county are advised by NWS Mount Holly to watch forecast updates.",
        category="Weather",
        sources=[{"name": "NWS Mount Holly", "url": storm[0]["url"], "kind": "official"}],
    )
    assert news_writer.validate_post(good_storm, storm, now_ms=DEC21_MS) == []
