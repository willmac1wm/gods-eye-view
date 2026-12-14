#!/usr/bin/env python3
"""poller.py — Cape May County Fire Wire group poller.

Reads the Fire Wire Facebook group (id 1581129035467388) READ-ONLY
through William's linked account via the Muse facebook connector
(/opt/hatch/bin/facebook-cli), parses posts + comments with the
sidecar's Fire Wire grammar (sidecar/app/dispatch_parse.py — the one
parser, extended, never a parallel one), and writes:

  <home>/out/firewire_group_feed.json   the feed the sidecar serves
                                        (sidecar/app/firewire_group.py)
  <home>/drafts/<incident_key>.md      a DRAFT news post per major
                                        incident (report.py) — files
                                        for William's approval, never
                                        published or sent
  <home>/state.json                     dedupe/progress state

William's source ruling (2026-12-13): the group is a usable source,
with per-post attribution. This program never posts, comments or
reacts — it only reads. Resident media is recorded as a link with
its author, never downloaded.

Cadence: one run lists the newest posts and refreshes comments on
open incidents. Intended cadence is 5 minutes via cron (see
README.md) — cron is NOT installed by this program; a single manual
run is the default and the verification mode.

Usage:
  python3 poller.py [--home DIR] [--group-id ID] [--limit N]
                    [--post-id ID ...] [--max-comment-pages N]
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "sidecar"))

from app import dispatch_parse as dp  # noqa: E402
from app.firewire_group import block_level  # noqa: E402

import report as report_mod  # noqa: E402

FB_CLI = os.environ.get("FB_CLI", "/opt/hatch/bin/facebook-cli")
DEFAULT_GROUP_ID = "1581129035467388"
GROUP_NAME = "Cape May County Fire Wire"
SOURCE_LABEL = "Fire Wire group — human-posted scanner report"
MEDIA_TOWNS = sorted(
    set(dp.TOWN_ALIASES.values()) | {"Stone Harbor", "Avalon"}, key=len, reverse=True
)
FIRE_WORDS = ("fire", "structure", "burning", "smoke")
MEDIA_WINDOW_S = 3 * 3600


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _run_cli(args: list[str]) -> dict[str, Any]:
    """One facebook-cli call; returns its parsed JSON. Read-only
    subcommands only — this list is the whole surface the poller uses."""
    allowed = {("groups", "posts"), ("post", "read"), ("post", "comments")}
    if tuple(args[:2]) not in allowed:
        raise ValueError(f"poller may not call facebook-cli {args[:2]}")
    proc = subprocess.run(
        [FB_CLI, *args], capture_output=True, text=True, timeout=120
    )
    if proc.returncode != 0:
        raise RuntimeError(f"facebook-cli {args[:2]} failed: {proc.stderr.strip()[:300]}")
    return json.loads(proc.stdout)


def fetch_group_posts(group_id: str, limit: int) -> list[dict[str, Any]]:
    out = _run_cli(
        ["groups", "posts", "--group-id", group_id, "--sort-by", "NEW_POSTS",
         "--limit", str(limit)]
    )
    return out.get("data", [])


def fetch_post(post_id: str) -> dict[str, Any] | None:
    out = _run_cli(["post", "read", "--post-id", post_id])
    posts = out.get("posts", [])
    return posts[0] if posts else None


def fetch_comments(post_id: str, max_pages: int) -> list[dict[str, Any]]:
    """All comments on a post (newest first from the API), re-sorted
    oldest first — the thread is a timeline."""
    comments: list[dict[str, Any]] = []
    after: str | None = None
    for _ in range(max_pages):
        args = ["post", "comments", "read", "--post-id", post_id, "--limit", "20"]
        if after:
            args += ["--after", after]
        out = _run_cli(args)
        comments.extend(out.get("data", []))
        after = (out.get("paging") or {}).get("cursors", {}).get("after")
        if not after:
            break
        time.sleep(0.3)
    comments.sort(key=lambda c: c.get("created_time") or 0)
    return comments


def _iso(epoch: int | float | None) -> str | None:
    if not epoch:
        return None
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat()


def _post_epoch(post: dict[str, Any]) -> int:
    created = post.get("created_at") or ""
    try:
        return int(datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp())
    except ValueError:
        return int(post.get("creation_time") or 0)


def _call_label(parsed: dict[str, Any]) -> str:
    raw = (parsed.get("call_type_raw") or "").split("\n")[0].strip(" *")
    if not raw:
        return "Incident"
    label = raw[0].upper() + raw[1:]
    if parsed.get("call_type") == "structure_fire" and "fire" not in label.lower():
        label += " fire"
    return label


def _progression_entry(at_iso: str | None, signal: str, source_url: str,
                       text: str, **extra: Any) -> dict[str, Any]:
    entry = {"at": at_iso, "signal": signal, "text": text, "source_url": source_url}
    entry.update(extra)
    return entry


def build_incident(post: dict[str, Any], parsed: dict[str, Any],
                   comments: list[dict[str, Any]]) -> dict[str, Any]:
    """Assemble one feed incident from a parsed dispatch post and the
    update signals in its comments."""
    post_id = str(post.get("post_id") or post.get("id"))
    post_url = post.get("url") or (
        f"https://facebook.com/groups/{DEFAULT_GROUP_ID}/permalink/{post_id}/"
    )
    posted_iso = _iso(_post_epoch(post))
    progression: list[dict[str, Any]] = [
        _progression_entry(posted_iso, "dispatch", post_url, post.get("post_caption") or "")
    ]
    units: list[dict[str, Any]] = list(parsed.get("units", []))
    seen_units = {(u["type"], u["number"]) for u in units}
    added_units: list[dict[str, Any]] = []
    requests: list[str] = list(parsed.get("special_requests", []))
    alarm = parsed.get("alarm_level") or 0
    status = "reported"

    def _add_unit(u: dict[str, Any], added: bool) -> None:
        key = (u.get("type"), u.get("number"))
        if key in seen_units:
            return
        seen_units.add(key)
        units.append(u)
        if added:
            added_units.append(u)

    for c in comments:
        text = (c.get("text") or "").strip()
        if not text:
            continue
        upd = dp.parse_update(text)
        if upd is None:
            continue
        at_iso = _iso(c.get("created_time"))
        url = c.get("comment_url") or post_url
        for sig in upd["signals"]:
            kind = sig["signal"]
            if kind == "alarm":
                alarm = max(alarm, sig.get("alarm_level") or 0)
                progression.append(
                    _progression_entry(at_iso, "alarm", url, text,
                                       alarm_level=sig.get("alarm_level"))
                )
                status = "escalated" if status == "reported" else status
            elif kind == "special_request":
                req = sig.get("request", "")
                if req and req not in requests:
                    requests.append(req)
                progression.append(
                    _progression_entry(at_iso, "special_request", url, text, request=req)
                )
            elif kind == "unit_request":
                _add_unit(sig["unit"], added=True)
                if sig.get("from_town"):
                    progression.append(
                        _progression_entry(at_iso, "unit_request", url, text,
                                           unit=sig["unit"],
                                           from_town=sig["from_town"])
                    )
            elif kind == "additional_units":
                for u in sig.get("units", []):
                    _add_unit(u, added=True)
                progression.append(
                    _progression_entry(at_iso, "additional_units", url, text,
                                       units=sig.get("units", []))
                )
            elif kind == "support":
                _add_unit(sig["unit"], added=True)
                progression.append(
                    _progression_entry(at_iso, "support", url, text, unit=sig["unit"])
                )
            elif kind == "condition":
                progression.append(
                    _progression_entry(at_iso, "condition", url, text,
                                       detail=sig.get("detail", text))
                )
                if status == "reported":
                    status = "working"
            elif kind == "under_control":
                progression.append(_progression_entry(at_iso, "under_control", url, text))
                status = "under_control"
            elif kind == "status":
                for u in sig.get("units", []):
                    _add_unit(u, added=True)
                if sig.get("status_signal") == "units_clear" and status != "under_control":
                    status = "cleared"
                progression.append(
                    _progression_entry(at_iso, "status", url, text,
                                       status_signal=sig.get("status_signal"))
                )

    progression.sort(key=lambda e: e.get("at") or "")
    merged = dict(parsed)
    merged["alarm_level"] = alarm or None
    merged["special_requests"] = requests
    major = dp.classify_major(merged)
    return {
        "incident_key": f"fw-{post_id}",
        "source_post_id": post_id,
        "source_post_url": post_url,
        "source_author": post.get("owner_name") or post.get("username"),
        "group_id": DEFAULT_GROUP_ID,
        "call_type": parsed.get("call_type"),
        "call_type_label": _call_label(parsed),
        "title": f"{_call_label(parsed)} — {parsed.get('town')}",
        "municipality": parsed.get("town"),
        "location_reported": parsed.get("location"),
        "location_public": block_level(parsed.get("location") or ""),
        "units": units,
        "initial_units": parsed.get("units", []),
        "added_units": added_units,
        "alarm_level": alarm or None,
        "special_requests": requests,
        "qualifiers": parsed.get("qualifiers", []),
        "severity": parsed.get("severity"),
        "major": major["major"],
        "tier": major["tier"],
        "major_reasons": major["reasons"],
        "status": status,
        "status_progression": progression,
        "first_reported_at": posted_iso,
        "updated_at": progression[-1]["at"] if progression else posted_iso,
        "media": [],
        "source": {"kind": "firewire_group", "label": SOURCE_LABEL, "group": GROUP_NAME},
    }


def _is_media_post(post: dict[str, Any]) -> str | None:
    """A non-dispatch post that looks like incident media: returns the
    municipality it names, else None."""
    caption = (post.get("post_caption") or post.get("content") or "").strip()
    if not caption or len(caption) > 200:
        return None
    low = caption.lower()
    if not any(w in low for w in FIRE_WORDS):
        return None
    for town in MEDIA_TOWNS:
        if town.lower() in low:
            return town
    return None


def _atomic_write(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def run(home: Path, group_id: str, limit: int, post_ids: list[str],
        max_comment_pages: int) -> dict[str, Any]:
    state_path = home / "state.json"
    state: dict[str, Any] = {"posts": {}, "incidents": {}, "drafts": {}}
    if state_path.exists():
        state.update(json.loads(state_path.read_text(encoding="utf-8")))

    listed = fetch_group_posts(group_id, limit)
    by_id: dict[str, dict[str, Any]] = {}
    for p in listed:
        pid = str(p.get("id") or "")
        if pid:
            by_id[pid] = p
    for pid in post_ids:
        if pid not in by_id:
            by_id[pid] = {"id": pid}

    incidents: dict[str, dict[str, Any]] = {}
    feed_path = home / "out" / "firewire_group_feed.json"
    if feed_path.exists():
        old = json.loads(feed_path.read_text(encoding="utf-8"))
        for inc in old.get("incidents", []):
            incidents[inc["incident_key"]] = inc

    summary = {"listed": len(listed), "new_incidents": 0, "updated": 0,
               "media_attached": 0, "drafts_written": 0, "skipped": 0}

    media_candidates: list[tuple[dict[str, Any], str]] = []
    for pid, stub in by_id.items():
        tracked = state["posts"].get(pid)
        known_incident = state["incidents"].get(pid)
        if tracked and tracked.get("closed") and not known_incident:
            continue
        post = fetch_post(pid)
        time.sleep(0.3)
        if post is None:
            summary["skipped"] += 1
            continue
        caption = post.get("post_caption") or stub.get("content") or ""
        parsed = dp.parse(caption)
        if parsed is not None and parsed.get("is_incident"):
            comments = fetch_comments(pid, max_comment_pages)
            incident = build_incident(post, parsed, comments)
            key = incident["incident_key"]
            # Preserve media attached by earlier runs.
            if key in incidents:
                incident["media"] = incidents[key].get("media", [])
                summary["updated"] += 1
            else:
                summary["new_incidents"] += 1
            incidents[key] = incident
            state["incidents"][pid] = key
            closed = incident["status"] in ("under_control", "cleared")
            state["posts"][pid] = {
                "first_seen_at": (tracked or {}).get("first_seen_at", _now_iso()),
                "comment_count": len(comments),
                "closed": closed,
            }
        else:
            town = _is_media_post({**stub, **post})
            if town:
                media_candidates.append((post, town))
            state["posts"][pid] = {
                "first_seen_at": (tracked or {}).get("first_seen_at", _now_iso()),
                "comment_count": post.get("comments") or 0,
                "closed": True,
            }

    # Attach media posts to the matching open incident (same town,
    # fire family, within the window). Link only — never downloaded.
    for post, town in media_candidates:
        pid = str(post.get("post_id") or post.get("id"))
        p_epoch = _post_epoch(post)
        best: dict[str, Any] | None = None
        best_delta = None
        for inc in incidents.values():
            if inc.get("municipality") != town:
                continue
            if inc.get("call_type") not in ("structure_fire", "fire"):
                continue
            first = inc.get("first_reported_at") or ""
            try:
                i_epoch = int(datetime.fromisoformat(
                    first.replace("Z", "+00:00")).timestamp())
            except ValueError:
                continue
            delta = abs(p_epoch - i_epoch)
            if delta <= MEDIA_WINDOW_S and (best_delta is None or delta < best_delta):
                best, best_delta = inc, delta
        if best is None:
            continue
        url = post.get("url") or (
            f"https://facebook.com/groups/{group_id}/permalink/{pid}/"
        )
        if any(m.get("post_id") == pid for m in best["media"]):
            continue
        best["media"].append({
            "post_id": pid,
            "url": url,
            "author": post.get("owner_name") or post.get("username"),
            "caption": post.get("post_caption") or "",
            "kind": "group_post",
            "note": "Link only — resident media is never copied. "
                    "Publishable copies arrive via the /submit door.",
        })
        summary["media_attached"] += 1

    feed_incidents = sorted(
        incidents.values(), key=lambda i: i.get("first_reported_at") or "", reverse=True
    )
    feed = {
        "schema": "firewire-group-feed/1",
        "generated_at": _now_iso(),
        "source": {
            "kind": "firewire_group",
            "label": SOURCE_LABEL,
            "group": GROUP_NAME,
            "group_id": group_id,
            "ruling": "William, 2026-12-13: the Fire Wire group is a "
                      "usable source, with per-post attribution.",
        },
        "incidents": feed_incidents,
    }
    _atomic_write(feed_path, feed)

    # Drafts for major incidents, refreshed when the incident changes.
    drafts_dir = home / "drafts"
    drafts_dir.mkdir(parents=True, exist_ok=True)
    for inc in feed_incidents:
        if not inc.get("major"):
            continue
        key = inc["incident_key"]
        if state["drafts"].get(key) == inc.get("updated_at"):
            continue
        # The draft generator reads 'units' as the responding set;
        # the lede names the initial dispatch units.
        draft_incident = {**inc, "units": inc.get("initial_units", inc["units"])}
        (drafts_dir / f"{key}.md").write_text(
            report_mod.build_draft(draft_incident), encoding="utf-8"
        )
        state["drafts"][key] = inc.get("updated_at")
        summary["drafts_written"] += 1

    _atomic_write(state_path, state)
    summary["incidents_total"] = len(feed_incidents)
    summary["feed"] = str(feed_path)
    return summary


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--home", default=os.environ.get(
        "FIREWIRE_POLLER_HOME", str(Path.home() / "workspace" / "firewire-poller")))
    ap.add_argument("--group-id", default=DEFAULT_GROUP_ID)
    ap.add_argument("--limit", type=int, default=10)
    ap.add_argument("--post-id", action="append", default=[])
    ap.add_argument("--max-comment-pages", type=int, default=6)
    args = ap.parse_args()
    summary = run(Path(args.home), args.group_id, args.limit,
                  args.post_id, args.max_comment_pages)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
