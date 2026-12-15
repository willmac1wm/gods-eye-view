# Fleet Tracker (USNI) layer

Plots the weekly **USNI News Fleet and Marine Tracker** as broad region
circles for the capital ships it names — aircraft carriers (CVN) and
big-deck amphibious ships (LHA/LHD), with their strike group / amphibious
ready group, region and status.

## The one rule: circles, never pins

The Navy does not publish exact ship positions, and USNI reports
**regions**. Every ship renders as one circle: the region centroid from
the region table plus that region's broad radius (150–900 nm). There is
no point marker, pin or label-as-position anywhere in this layer — a pin
would claim a precision the source does not have. The layer panel shows
the caveat with the data:

> Approximate region, not an exact position — source: USNI News Fleet
> and Marine Tracker

## Where the data comes from

USNI News sits behind Cloudflare bot protection: the RSS feed and the
tracker articles return HTTP 403 to automated clients, and this project
does not evade bot protection (no user-agent rotation, no challenge
solving, no scraping a republisher). Instead, a weekly reader reads the
newest tracker article at a human pace, extracts the facts (ship, group,
region, status — never article text), maps each named region through the
region table in `~/workspace/cape-news/USNI-FLEET-WATCH-BLOCKED.md`, and
writes one JSON snapshot per week. Those snapshots are bundled here in
`snapshots.json`; the layer's source validates and serves them, with the
newest week drawn on the map and every week available in the data.

## Weekly refresh (no code change)

1. Take the newest snapshot JSON the weekly reader wrote
   (`usni-weekly/<article-date>.json`, schema:
   `{article_date, article_url, caveat, notes, ships: [{ship, hull,
   group, region, status, center_lat, center_lon, radius_nm, note?}]}`).
2. Append that object to the `weeks` array in `snapshots.json` in this
   folder. Keep the older weeks — they are the layer's history.
3. That's it. The layer picks the newest `article_date` automatically.
   Records with an unknown region or unusable geometry are skipped by
   validation, never guessed.

## Files

- `records.js` — pure normalization/validation, nm→m conversion, circle
  descriptors (no Cesium).
- `model.js` — status colours, overlay label entries, analyst records.
- `source.js` — the bundled-snapshot source (`getSnapshot`).
- `index.js` — the layer: ellipse entities + overlay labels, panel row
  controls (caveat, legend, ship list), analyst seam, stats.
- `snapshots.json` — the bundled weekly snapshots (see refresh above).

Credit: "Source: USNI News Fleet and Marine Tracker". Facts only, always
linked to the article — see `DATA_SOURCES.md`.
