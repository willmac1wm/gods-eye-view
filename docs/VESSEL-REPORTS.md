# Reported vessels — ship reports in, probability circles out

Some vessels — Navy warships above all — do not broadcast AIS, so no
live feed can place them. What exists instead are **reports**: a
sighting, an official release, a radio call, a news item. A report
places a vessel at or near a position at a time, with some
uncertainty, and the honest map answer to a report is not a pin: it
is an **estimated centre inside a probability circle** that grows as
the report ages.

This is the design for that pipeline. It is a map behaviour, not a
document product: nothing here generates a "ship report" file.

## The pieces

| Piece | Where | Job |
| --- | --- | --- |
| Store + ingest | `sidecar/app/vessel_reports.py`, routes in `sidecar/main.py` | Validate and keep reports, one live report per vessel; serve the current set at `GET /api/vessel-reports` |
| Estimate | `server/providers/local/reportedVessels.js` | Turn each report into an estimated centre + probability radius at serve time (`/api/local/reported-vessels`) |
| Map | `src/layers/localFeatures/` (definition `reported-vessels` + a circle branch in the shared renderer) | Amber marker + dashed probability circle, REPORTED panel record; layer off by default |

## Receiving a report

Two doors, both local:

1. **POST `http://127.0.0.1:8120/api/vessel-reports`** — one report
   object per call. The sidecar is loopback-only and the Node app
   does not proxy this POST, so this is an operator door on the host,
   never a public endpoint.
2. **File drop** — write a `.json` file (one report object, or a list
   of them) into the ingest folder (default
   `sidecar/data/vessel-reports-ingest/`, env
   `VESSEL_REPORTS_INGEST_DIR`). The sidecar scans it every minute;
   good drops move to `processed/`, bad ones to `errors/` with the
   reason logged. One bad drop never stalls the scan.

Report shape (schema `vessel-report/1`):

```json
{
  "vessel": "USCGC Spencer (WMEC 905)",
  "reported_at": "2026-12-14T19:00:00Z",
  "lat": 38.95, "lon": -74.90,
  "course_deg": 90, "speed_kt": 12,
  "source": "USCG Sector Delaware Bay release",
  "source_ref": "https://…",
  "text": "…",
  "uncertainty_nm": 8
}
```

- `vessel` is the identity **as reported** — a name, a class, or
  "Unidentified government vessel" are all acceptable. It is never
  "confirmed" into something stronger than the source said.
- Position is `lat` + `lon`, **or** `area`: a named local water the
  store can centre (`delaware bay`, `cape may harbor`,
  `delaware bay entrance`, `hereford inlet`, … — the full list is
  `NAMED_AREAS` in the module and in `GET /api/vessel-reports/status`).
  An unknown area is rejected with the known list in the error.
- `course_deg` / `speed_kt` / `uncertainty_nm` are optional and are
  only ever what the report itself carried.
- `source` is required: who or what reported it. It prints on the map
  record verbatim.

Store rules:

- **One live report per vessel.** A newer report replaces the older
  one; a stale report (older than the stored one) is rejected, so a
  late drop can never rewind the picture.
- **Lifetime 48 h** (env `VESSEL_REPORTS_TTL_HOURS`). Reports older
  than that are never served; a report already older than the TTL at
  ingest is rejected.
- The live store starts **empty**. Nothing is seeded, backfilled or
  invented: no report, no vessel on the map.

## The probability model

Computed fresh at every serve by the Node provider, from the stored
report and the current time. Constants (defaults; each is
env-overridable as `GEV_REPORTED_VESSELS_*`):

| Constant | Default | Meaning |
| --- | --- | --- |
| `DEFAULT_UNCERTAINTY_NM` | 5 | Circle radius at report time, position report |
| `AREA_UNCERTAINTY_NM` | 15 | Circle radius at report time, named-area report |
| `DEFAULT_SPEED_KT` | 15 | Planning speed for radius growth when the report carried no speed |
| `MAX_RADIUS_NM` | 100 | The circle never grows past this |
| `TTL_HOURS` | 48 | Report lifetime (matches the sidecar store) |

Rules:

- A report's own `uncertainty_nm`, when it carries one, replaces the
  default starting radius.
- **Centre**: the reported position. When the report carried both a
  course and a speed, the centre **dead-reckons** along them as time
  passes. Speed without a course never moves the centre.
- **Radius**: starting radius + speed × age. The speed is the
  report's own when given, else the 15 kt planning speed. The growth
  is deliberately the full speed, not a fraction: the circle claims
  "the vessel could be anywhere in here", and anywhere includes
  straight-line full-speed travel in any direction.
- **Expiry**: past 48 h the vessel drops off the map entirely. A
  fresher report for the same vessel restarts the clock with its own
  position and uncertainty.

## How it renders, and what it never does

- Amber marker at the estimated centre, a **dashed** circle outline
  with a faint fill. Dashed and amber are deliberate: no AIS contact
  looks like this, and the circle cannot be mistaken for a measured
  area boundary or a vessel track (there is no track — a reported
  vessel has one estimate, not a path).
- The panel record is headed **REPORTED VESSEL — ESTIMATED POSITION**
  and carries the standing label: *"Estimated from a report — not a
  live position or AIS fix."* It shows the reported position, the
  current radius, the report's age, the reported course/speed when
  given, and the source.
- The layer is **off by default** and excluded from the My Town
  filter (an estimate at sea is not a town item).
- A reported vessel is never merged into, snapped to, or confirmed by
  the AIS picture. If an AIS contact later appears, that is a
  separate fact on a separate layer.

## Tests

- `sidecar/tests/test_vessel_reports_offline.py` — validation,
  area resolution, replacement (newer wins, stale rejected), the
  TTL window, the file-drop scan.
- `server/providers/local/reportedVessels.test.mjs` — dead-reckoning
  maths, radius at report time (position / stated / area), growth at
  reported vs planning speed, the cap, expiry, newest-per-vessel
  shaping.
