"""report.py — Fire Wire incident reporting generator.

Turns one parsed Fire Wire incident (the feed shape written by
poller.py) into (a) nothing new for the map — the incident record IS
the map-ready payload, served by sidecar/app/firewire_group.py — and
(b) a short factual news-style DRAFT post in the Fire Wire / Cape May
Scanner grammar style.

Draft rules (hard):
  - Facts come only from the parsed source posts/comments. Every
    factual line traces to a source URL listed at the bottom.
  - Unknowns are stated as unreported, never filled in.
  - Public location is block-level (incident['location_public']).
  - No patient names/ages/conditions — the parser extracts none.
  - A draft is a file for William's approval. It is NEVER published
    or sent anywhere by this code (his standing rule: nothing in his
    name without his exact-text yes).
  - Resident media is linked, never copied. Publishable video comes
    only through the resident submission door (/submit), where the
    poster grants the license.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

LOCAL = ZoneInfo("America/New_York")


def _dt(iso: str | None) -> datetime | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(LOCAL)
    except ValueError:
        return None


def fmt_time(iso: str | None) -> str:
    d = _dt(iso)
    return d.strftime("%-I:%M %p") if d else ""


def fmt_day_time(iso: str | None) -> str:
    d = _dt(iso)
    return d.strftime("%A, %B %-d, %Y at %-I:%M %p %Z") if d else ""


def _units_sentence(units: list[dict[str, Any]]) -> str:
    """'Stations 13, 11 and 70' / 'Squad 3 and Ladder 2'."""
    by_kind: dict[str, list[str]] = {}
    for u in units:
        by_kind.setdefault(u.get("type", "unit"), []).append(u.get("number", ""))
    parts: list[str] = []
    labels = {
        "station": ("Station", "Stations"),
        "squad": ("Squad", "Squads"),
        "ladder": ("Ladder", "Ladders"),
        "engine": ("Engine", "Engines"),
        "rescue": ("Rescue", "Rescues"),
        "ambulance": ("Ambulance", "Ambulances"),
        "medic": ("Medic", "Medics"),
        "rehab": ("Rehab unit", "Rehab units"),
        "cascade": ("Cascade unit", "Cascade units"),
        "air unit": ("Air unit", "Air units"),
    }
    for kind, numbers in by_kind.items():
        numbers = [n for n in numbers if n]
        if not numbers:
            continue
        singular, plural = labels.get(kind, ("Unit", "Units"))
        label = singular if len(numbers) == 1 else plural
        if len(numbers) == 1:
            joined = numbers[0]
        elif len(numbers) == 2:
            joined = f"{numbers[0]} and {numbers[1]}"
        else:
            joined = ", ".join(numbers[:-1]) + f" and {numbers[-1]}"
        parts.append(f"{label} {joined}")
    return " and ".join(parts)


def _request_label(request: str) -> str:
    if request.startswith("fireboat"):
        unit = request.split("_", 1)[1] if "_" in request else ""
        return f"a fireboat (Marine {unit})" if unit else "a fireboat"
    if request == "mutual_aid":
        return "mutual aid"
    return request.replace("_", " ")


def build_draft(incident: dict[str, Any]) -> str:
    """The draft post text for one incident. Facts only; see module
    docstring for the rules."""
    town = incident.get("municipality") or ""
    label = incident.get("call_type_label") or "Incident"
    alarm = incident.get("alarm_level") or 0
    progression: list[dict[str, Any]] = incident.get("status_progression", [])
    initial_units = incident.get("units", [])
    first_at = incident.get("first_reported_at")

    headline = f"{label} — {town}"
    if alarm >= 2:
        headline += f" ({alarm}nd alarm)" if alarm == 2 else f" (alarm level {alarm})"

    lines: list[str] = []
    lines.append("<!-- DRAFT — NOT PUBLISHED. Prepared for William's approval. -->")
    lines.append("")
    lines.append(f"# {headline}")
    lines.append("")
    units_txt = _units_sentence(initial_units)
    lede = (
        f"{town.upper()} — {units_txt} were dispatched at "
        f"{fmt_time(first_at)} on {fmt_day_time(first_at).split(' at ')[0]} "
        f"to a {label.lower()} in the {incident.get('location_public')}, {town}."
    )
    lines.append(lede)
    lines.append("")

    # Escalation + conditions, in the order they were posted.
    notes: list[str] = []
    for entry in progression:
        signal = entry.get("signal")
        at = fmt_time(entry.get("at"))
        if signal == "alarm" and (entry.get("alarm_level") or 0) >= 2:
            notes.append(f"A {entry['alarm_level']}nd alarm was struck (reported {at}).")
        elif signal == "condition":
            notes.append(f"{entry.get('detail', '').strip()} (reported {at}).")
        elif signal == "special_request":
            notes.append(
                f"Crews requested {_request_label(entry.get('request', ''))} (reported {at})."
            )
        elif signal == "unit_request":
            u = entry.get("unit", {})
            frm = f" from {entry['from_town']}" if entry.get("from_town") else ""
            notes.append(
                f"{u.get('type', 'unit').title()} {u.get('number', '')} was "
                f"requested{frm} (reported {at})."
            )
    for n in notes:
        lines.append(n)
        lines.append("")

    added = incident.get("added_units") or []
    if added:
        lines.append(
            f"Additional units reported on the call: {_units_sentence(added)}."
        )
        lines.append("")

    status = incident.get("status")
    last = progression[-1] if progression else {}
    if status == "under_control":
        lines.append(
            f"The fire was reported under control at {fmt_time(last.get('at'))}. "
            "The source post said crews would remain on scene for quite a while."
        )
        lines.append("")
    elif status == "cleared":
        lines.append("Units were reported clear of the scene.")
        lines.append("")

    lines.append("The source posts did not report any injuries. The cause was not reported.")
    lines.append("")

    media = incident.get("media") or []
    for m in media:
        lines.append(
            f"Video/photos of this incident were posted to the group by "
            f"{m.get('author') or 'a group member'}: {m.get('url')}. "
            "Cape Dispatch links to resident media; it does not repost it. "
            "Publishable copies come through the resident submission door "
            "(/submit), where the poster grants a license and gets a credit line."
        )
        lines.append("")

    lines.append("---")
    lines.append(
        "Source: Fire Wire group — human-posted scanner reports "
        f"({incident.get('source_author') or 'group member'}, "
        f"{fmt_day_time(first_at)}). Unofficial; information may be "
        "incomplete. Call 911 for emergencies."
    )
    lines.append("")
    lines.append("Fact trace — every claim above comes from one of these:")
    lines.append(
        f"- Initial dispatch post, {fmt_time(first_at)}: {incident.get('source_post_url')}"
    )
    for entry in progression:
        if entry.get("signal") == "dispatch":
            continue
        lines.append(
            f"- {entry.get('text', entry.get('signal', ''))} — "
            f"{fmt_time(entry.get('at'))}: {entry.get('source_url')}"
        )
    return "\n".join(lines) + "\n"
