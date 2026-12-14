# Fire Wire group detection + reporting

**Status: built and verified end-to-end 2026-12-13 (Stone Harbor
second-alarm fire). Staged in PR only — nothing here is live until
William merges and deploys it, and the poller runs only when its
cron is enabled (it is not).**

## Why this exists

On 2026-12-13 a second-alarm fire destroyed condo units at
316–318 83rd Street, Stone Harbor. Cape Dispatch saw it the way
everyone did — a resident's Facebook video, hours in. But the
dispatch detail was public within minutes in the Cape May County
Fire Wire group: the initial post carried the units, the address and
the second alarm, and its comments carried the escalation (heavy
fire, fireboat requested, additional stations, under control). This
pipe turns those human-posted scanner reports into structured Cape
Dispatch incidents and draft reports while an incident is still
happening.

## Source ruling

William, 2026-12-13 ("Build it", following the post-mortem that
named the outstanding question): **the Fire Wire group is a usable
source, with per-post attribution.** Every record carries the label
"Fire Wire group — human-posted scanner report", the post author and
the post URL. These are residents' reports of public radio traffic,
not an official CAD feed, and the products say so. The ruling can be
reversed by William at any time; reversing it means stopping the
poller — no other component depends on the feed existing.

Access is read-only, through William's own linked Facebook account
via the Muse facebook connector (`facebook-cli`). The poller calls
exactly three read subcommands (`groups posts`, `post read`,
`post comments read`). It never posts, comments or reacts. Resident
media is recorded as a link with its author — never downloaded or
re-uploaded (photographer copyright). Publishable video arrives
through the resident submission door (`/submit`, PR #89), where the
poster grants the license and gets the credit line.

## Shape

```
Facebook group ──facebook-cli (read-only)──▶ tools/firewire_poller
  (VM, where the linked account lives)         │  parses with
                                               │  sidecar/app/dispatch_parse.py
                                               ▼
                        out/firewire_group_feed.json  (schema
                        firewire-group-feed/1) + drafts/*.md
                                               │
                        sidecar/app/firewire_group.py reads the feed
                                               ▼
              GET /api/firewire/status · GET /api/firewire/incidents
              + 5-min loop folds incidents into news_alerts
                (record_alert, same anomaly contract as
                dispatch_parse.dispatch_to_anomaly) → /api/alerts
                                               ▼
              Node proxy mount /api/firewire (server/providers/sidecar.js)
```

- **Poller** (`tools/firewire_poller/poller.py`): lists the group's
  newest posts, dedupes by post_id in a persistent state file,
  parses dispatch posts with the existing Fire Wire grammar
  (extended in this PR — no parallel parser), and for incident posts
  reads the comments, where escalations live. Non-dispatch posts
  that name a town + fire keywords are treated as media and attached
  (link only) to the matching open incident. State, feed and drafts
  live in the poller home (`FIREWIRE_POLLER_HOME`, default
  `~/workspace/firewire-poller`) — never in the repo.
- **Parser** (`sidecar/app/dispatch_parse.py`): extensions are
  full-name town aliases, stray-token tolerance ("ST 13 11 70 ?
  STONE HARBOR …"), alarm-level extraction, special requests
  (fireboat with unit, mutual aid), `parse_update()` for comment
  signals (alarm, condition, special/unit requests, additional
  units, support units, under-control), and `classify_major()`.
- **Major classification**: a structure fire, a second-or-higher
  alarm, or critical severity is a major incident, tier
  `county_top`. Classification ignores distance from any home —
  the Stone Harbor fire sat ~8 mi from William's house, outside
  the 5-mi home-alert radius, and is still a top county incident.
- **Bridge** (`sidecar/app/firewire_group.py`): loads the feed
  (path from `FIREWIRE_GROUP_FEED_FILE`, default
  `sidecar/data/firewire_group_feed.json`), serves map-ready
  payloads (municipality-centroid geocode from `src/cityPois.js`
  bounds, precision labelled `municipality`), and records incidents
  into `news_alerts` idempotently.
- **Reporting generator** (`tools/firewire_poller/report.py`):
  for each major incident, a draft post in the Fire Wire / Cape May
  Scanner style. Facts only from the parsed posts; every claim
  traces to a source URL printed in the draft; unknowns are stated
  as unreported; public location is block-level; no patient details
  (the parser extracts none). **Drafts are files for William's
  approval — never published or sent by any code here.**

## Guardrails

- Block-level public locations: the as-reported address
  ("316 83rd") is kept in the internal record
  (`location_reported`); payloads, alerts and drafts use the rounded
  form ("300 block of 83rd Street") — the standing Fire Wire spec
  rule, enforced by `firewire_group.block_level()` and a test that
  asserts the house number never reaches alert text.
- Station numbers are copied exactly as written, never inferred;
  a bare number in a comment thread ("73") is recorded flagged
  `bare: true`.
- No Broadcastify anything: this source is human-posted reports,
  not a stream, and the banned service is not touched.

## Turning it on (William's steps, in order)

1. Merge this PR (and note PR #92 is independent — neither needs
   the other).
2. Deploy the sidecar change via `scripts/legion/deploy.ps1` on
   Legion (his per-launch OK), with `FIREWIRE_GROUP_FEED_FILE`
   pointing at wherever the feed file will live for the sidecar.
3. Enable the poller cron on the VM (the exact line is in
   `tools/firewire_poller/README.md`). Until then the poller runs
   only by hand: `python3 tools/firewire_poller/poller.py`.
4. Drafts appear in the poller home's `drafts/` folder; publishing
   any of them is a separate exact-text approval, as always.
