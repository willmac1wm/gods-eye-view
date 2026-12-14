# Fire Wire group poller

Reads the Cape May County Fire Wire Facebook group (id
`1581129035467388`) **read-only** through William's linked account
via `/opt/hatch/bin/facebook-cli`, parses posts + comments with the
sidecar's Fire Wire grammar (`sidecar/app/dispatch_parse.py`), and
writes the feed the sidecar serves (`sidecar/app/firewire_group.py`)
plus a draft report per major incident. Design and source ruling:
`docs/FIREWIRE-GROUP.md`.

It never posts, comments or reacts. Its entire facebook-cli surface
is three read subcommands, enforced in code: `groups posts`,
`post read`, `post comments read`.

## Run it by hand (verification mode)

```sh
python3 tools/firewire_poller/poller.py            # one pass
python3 tools/firewire_poller/poller.py --post-id 4677283412518586
```

Runtime home (state, feed, drafts) defaults to
`~/workspace/firewire-poller`, override with `--home` or
`FIREWIRE_POLLER_HOME`:

- `state.json` — per-post dedupe state (first seen, comment count,
  closed) and which incidents already have drafts at which update
  time. A post whose incident reached under-control/cleared is
  closed and no longer comment-polled.
- `out/firewire_group_feed.json` — schema `firewire-group-feed/1`;
  this is the file `FIREWIRE_GROUP_FEED_FILE` should point at for
  the sidecar.
- `drafts/fw-<post_id>.md` — DRAFT news posts for major incidents,
  regenerated when an incident updates. Files for William's
  approval only; nothing here publishes or sends anything.

## Cadence

One pass lists the newest `--limit` posts (default 10) and refreshes
comments on open incidents. Intended cadence: **every 5 minutes**.
Comment fetches are capped (`--max-comment-pages`, default 6 pages
of 20) and calls are spaced — no hammering.

## Cron (NOT installed — William enables it)

```cron
*/5 * * * * cd /home/hatch/workspace/gods-eye-view-firewire && /usr/bin/python3 tools/firewire_poller/poller.py >> /home/hatch/workspace/firewire-poller/poller.log 2>&1
```

Until that line exists, the poller runs only when run by hand, and
the sidecar honestly reports the feed's age/absence at
`/api/firewire/status`.
