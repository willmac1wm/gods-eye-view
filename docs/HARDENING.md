# HARDENING — where Cape Dispatch can fail, and what catches it

Updated: December 15, 2026

This is the failure view of the app. `DATA_SOURCES.md` is the register of
every source (what it is, its terms, its cost). This document answers a
different question for the same list: **when this thing dies, what breaks,
how does the app notice, and what is the fail-safe?**

The rule the app is being hardened to, in William's words (Dec 15, 2026):
"find where things can fail and create fail safes before they happen."
The working form of that rule here is: **no silent dead ends.** A feed
that fails must say so, where the operator can see it, with its reason —
or serve its last good data with the age labeled. Never a blank map and
a caption that says "never."

Runtime incidents (things currently broken in production) live in
`docs/KNOWN-ISSUES.md`, not here. This file is about failure _points_ and
their fail-safes, including the ones not built yet (section 5, named as
follow-ups rather than papered over).

---

## 1. The worked example: OSM Places, December 15, 2026

OSM Places was toggled on over Sea Isle City and rendered nothing, at any
altitude. Its caption sat at "OpenStreetMap · never." No error appeared
anywhere. The rest of the site was healthy.

Investigation found the layer was not broken — it was _unfed and unable
to say so_:

1. **The layer has no feed of its own.** It displays the results of a
   voice place search (`setResults`, called only from the `osm_query`
   voice action). No search had run, so an empty map was the correct
   state.
2. **Production Overpass was configured** (`GET /api/overpass/status`
   returned `{"configured":true}`; had it not been, the data manager
   would have blocked the toggle outright). The one explanation the
   layer offered — "needs an Overpass server" — was wrong for the
   live site.
3. **The explanation never reached the caption anyway.** The layer
   returned a `statusMessage` but no `status`, and the layer panel only
   prints a status message for the guidance statuses (`zoom-in`,
   `empty`, `idle`). The caption fell through to source + last-update:
   "never," forever.
4. **Search failures left no trace.** A timed-out, busy or refused
   search reported only to the voice caller. The layer hardcoded
   `error: null`.

Fixed in PR #114: the layer reports `status: 'idle'` with a
configuration-aware message, and voice search outcomes are stamped into
the layer's stats (failure reason shown; cleared on the next answered
search; previous results stay on the map behind an error).

**The general lesson, which the rest of this document applies:** the
feeds most at risk are not the ones a layer fetches itself in `update()`
— the data manager watches those and surfaces their errors. The risk is
in data that arrives _sideways_: through a voice action, a user
submission, a receiver push, or a server proxy — paths whose failures
nobody's stats were watching.

---

## 2. What already watches for failure

These exist today and the audit builds on them; they are why most layers
already fail honestly.

- **Feed-state classification** (`src/data/feedState.js`): every layer's
  `getStats()` is normalized to nominal / loading / degraded / stale /
  partial / fallback / unavailable. The Data Layers panel renders the
  error, the fallback and the stale states in the row's caption, with a
  retry countdown when the layer provides one.
- **One snapshot envelope** (`src/data/layerSnapshot.js`): the panel,
  voice answers and the HUD summary all read the same per-layer state,
  last success and age, so a stale feed cannot be narrated as live.
- **Availability probes that block**: layers backed by
  operator-configured servers (Overpass for OSM Places and Directions,
  Nominatim) probe a status route; when the server says "not
  configured," enabling is refused with the reason instead of silently
  showing nothing.
- **Serve-stale in the Overpass proxy** (`server/providers/overpass/`):
  road/traffic queries are cached; when upstreams stall, the proxy
  serves the last good answer rather than nothing. (Documented field
  case, July 2026: mirrors down = "traffic takes forever to load.")
- **Honest-label degradation in the sidecar**: the Property File report
  degrades its live FEMA/USGS pulls to labeled gaps inside the payload —
  never an error page, never an invented value. The news ingest dedupes
  and prunes rather than failing the feed.
- **Loading feedback with dwell states** (`src/loadingFeedback.js`):
  the page-level status distinguishes loading, long-loading and failed
  batches instead of spinning forever.
- **The Sources tab** (PR #115): every source's state, last success and
  age in one list in the Local panel, worst first — including a
  **NO DATA YET** flag for a layer that is on, has received nothing and
  has reported no error (the exact shape section 1 wore).

---

## 3. Dependency inventory — what breaks, how it's noticed, the fail-safe

Grouped by how the data reaches the app. Source terms and costs are in
`DATA_SOURCES.md`; this is the failure view only.

### 3.1 The Overpass stack (operator-configured, `OVERPASS_UPSTREAMS`)

| Dependency                               | What breaks when it dies                                                 | How the app notices                                                                                             | Fail-safe                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Overpass upstreams (via `/api/overpass`) | Road network / traffic sync stalls; Directions routing; OSM place search | Proxy cache metrics; layer stats on the consuming layers; the page status can sit at SYNCING (see follow-up F3) | Proxy serves last good (cached) answers; OSM Places and Directions refuse to enable when unconfigured |
| `/api/osm/features` route                | Voice place search                                                       | The voice action's answer (timeout / busy / unavailable)                                                        | Failure stamped into the OSM Places layer stats, shown in its row and the Sources tab (PR #114)       |
| Photon (`PHOTON_URL`)                    | Place-name geocoding for search                                          | Search callers see the failure                                                                                  | None dedicated — follow-up F6                                                                         |
| OSRM (routing)                           | Directions routes                                                        | Directions is a guidance layer (idle until used); route failures surface in its flow                            | None dedicated — follow-up F6                                                                         |

### 3.2 Pipes the operator runs (Legion)

| Dependency                                                                 | What breaks when it dies                                 | How the app notices                                                                                               | Fail-safe                                                                                                               |
| -------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| News sidecar (`sidecar/`, port 8120)                                       | News tab, alerts API, Property File, audio archive, blog | The Local panel tabs show their load-error state with a retry                                                     | Each surface degrades independently; the sidecar's own stores are local SQLite, so a restart loses nothing              |
| Property store (`sidecar/data/property_store.sqlite`)                      | Property search / reports / click lookup                 | `/api/property/status` reports store presence and parcel counts; endpoints return a clean not-configured envelope | Honest "store not available" states in the page and the in-app tab (PRs #99, #113); never a crash or an invented parcel |
| The old CapeDispatch app (port 8100, `FIREWIRE_URL` / `CAPE_DISPATCH_URL`) | CAD, radio and health data the app reads from it         | The cape providers' own error handling                                                                            | Keep the service running (AGENTS.md); its retirement is a separate, undecided question                                  |
| Fire Wire poller (cron, 5 min)                                             | New scanner incidents stop arriving                      | Incident ages grow in the panel; nothing alarms                                                                   | Follow-up F4: surface poller age on the Sources tab                                                                     |
| AIS watcher (AISStream, `AISSTREAM_API_KEY`, silence timeout configured)   | Live vessels freeze at last positions                    | The vessels layer's own stats/stale state                                                                         | Derived sightings only reach clients; a silent watcher reads as stale, not live                                         |
| Local receivers (RTL-SDR: ADS-B, VDL2, scanner audio)                      | Local airband/ACARS/receiver layers stop                 | `localAdsb` and `vdl2` track their own `error` and `stale` in stats (verified in this audit)                      | Receiver state is shown in the Local SDR card; free-dongle supply is the standing constraint, not a software one        |

### 3.3 Keyless public services (fetched live, mostly via same-origin proxies)

NOAA GFS + ECMWF (wind), nowCOAST radar/satellite/lightning, NHC
cyclones, NWS api.weather.gov (alerts, plume winds), USGS (quakes, water
gauges), NOAA CO-OPS (tides), IEM storm reports, NJWxNet, IODA, GDACS,
USCG NAVCEN, FAA NAS Status, EIA fuel prices (key in §3.4), MassOutage,
aprs.fi/CWOP, CelesTrak (satellites), The Space Devs (launches), GDELT /
Google News RSS (headlines), iNaturalist + Acartia (wildlife), NIFC /
InciWeb (fire perimeters), disaster-history and outage aggregates.

- **What breaks:** one layer (or one Local panel card) per service.
- **How the app notices:** these are the well-watched class — each
  layer fetches in its own `update()`, so a failure lands in its stats
  and the panel caption and Sources tab show DEGRADED / STALE /
  UNAVAILABLE with the reason. Server proxies add their own caches
  (fuel 6 h, gauges 15 min, FAA status 2 min, outages 5 min), which
  ride out short upstream outages.
- **Fail-safe:** the stats contract itself, plus proxy caches. A
  systematic check during this audit confirmed the error/stale fields
  are present in the layers sampled (disaster history, emergency
  composite, GPS jamming, VDL2 all carry both).

### 3.4 Keyed services (a key or account is part of the failure surface)

| Dependency           | Key / config                                       | What breaks                                  | Noticed how                                                                                                                |
| -------------------- | -------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| OpenAQ               | `OPENAQ_API_KEY` (Legion env)                      | Air-quality sensor layer                     | Layer stats; key missing reads as no data — follow-up F5                                                                   |
| Gemini               | `GEMINI_API_KEY` + `GEV_PATTERN_REASONING_ENABLED` | Pattern reasoning (ships disabled by design) | Off until both are set; no silent half-state                                                                               |
| AISStream            | `AISSTREAM_API_KEY`                                | Live vessels                                 | See §3.2                                                                                                                   |
| Google Maps Platform | `GOOGLE_MAPS_API_KEY`                              | 3D tiles globe, Google street-level          | Esri World Imagery is the keyless default basemap when no Google/ion credential is configured                              |
| Cesium ion           | `CESIUM_ION_TOKEN`                                 | Ion terrain/imagery where configured         | Same fallback as above                                                                                                     |
| TomTom               | `TOMTOM_API_KEY`                                   | Traffic flow data                            | Layer stats                                                                                                                |
| Mapillary            | `MAPILLARY_CLIENT_TOKEN`                           | Street Level provider                        | Street Level summarizes per-provider coverage incl. key-required state                                                     |
| OpenSky              | `OPENSKY_AUTH_MODE` (OAuth)                        | Primary flight snapshot                      | adsb.lol is the built-in fallback; layerFeedState names the FALLBACK state in the caption — never presented as the primary |
| NASA FIRMS           | `FIRMS_MAP_KEY`                                    | Fire detections                              | Layer stats                                                                                                                |
| AirNow               | `AIRNOW_API_KEY`                                   | Air quality (AirNow)                         | Layer stats                                                                                                                |
| Copernicus CDSE      | `CDSE_CLIENT_ID/SECRET`                            | Recent imagery                               | Layer stats                                                                                                                |
| OpenAI               | `OPENAI_API_KEY`                                   | Voice/HUD summaries                          | Production runs `GEV_LLM_DISABLED=1`; the app is fully functional without it                                               |
| eBird                | key not yet obtained                               | Bird layer (PR #106, staged)                 | Ships behind its key; do not merge-expect it live                                                                          |

**The pattern to copy:** the Overpass/Nominatim status probe. A keyed
source that cannot answer should say "not configured / key rejected"
before the operator enables the layer and stares at an empty map.
Follow-up F5 extends the probe pattern to the keyed layers that lack
one.

### 3.5 Tiles and imagery

OpenFreeMap / OpenMapTiles (the OSM vector tiles), Esri World Imagery
(default basemap), Overture Maps, flood tiles, CCTV camera catalogs
(dozens of municipal sources behind the CCTV provider), FAA
WeatherCams, DelDOT and the other DOT camera feeds.

- **What breaks:** the basemap or one camera/imagery layer — visible
  immediately, which is its own alarm.
- **How the app notices:** tile failures are the loudest class there is
  (the map itself is missing). CCTV sources are catalog-driven with
  per-source caps and a presented directory; a dead catalog shows in
  the panel.
- **Fail-safe:** basemap fallback chain (Google → ion → Esri keyless).
  Camera catalogs degrade per-source, not all-or-nothing.

### 3.6 Bundled snapshots (no live fetch — the failure mode is staleness)

HIFLD installations (frozen Aug 2023, labeled "snapshot — not live"),
USNI Fleet Tracker regions (weekly human-paced read, bundled), NGA
ports/chokepoints, disaster history, ALPR camera locations (hourly
extract), TeleGeography cables (NonCommercial), the property store
(annual MOD-IV roll).

- **What breaks:** nothing at runtime — instead the data quietly ages.
- **Fail-safe:** labeling. Snapshots carry their as-of in the register
  and, where the layer shows a date, in the app. The failure to guard
  against is presenting a snapshot as live; the feed-state classifier
  reads bundled data as fallback/snapshot rather than nominal-live
  where the layer declares it.

### 3.7 Runtime configuration (the invisible dependencies)

- `OVERPASS_UPSTREAMS` empty ⇒ place search and routing refuse,
  honestly (probe). Set on Legion; not in `.env.example` defaults.
- `GEV_LLM_DISABLED=1` in production ⇒ all LLM features off by policy.
- `FIREWIRE_URL`, `CAPE_DISPATCH_URL` ⇒ the §3.2 pipe to the old app.
- Keys in §3.4 live in the Legion environment only — never in the repo,
  never in chat. A key that exists in the vault but not in the Legion
  env is a _staged_ feature, not a live one (OpenAQ was exactly this
  until its deploy step).

---

## 4. Findings (the headline list)

- **F1 — Side-channel data is the blind spot.** Layers fed by their own
  `update()` are watched by the manager; layers fed sideways (voice
  actions, submissions, pushes) were not. OSM Places was the proof.
  Fixed for OSM Places in PR #114. The same standard applies at merge
  time to Reported Vessels (PR #109, user-submitted sightings via the
  sidecar): its stats must carry submission/fetch failures before it
  ships.
- **F2 — The stats contract is widely honored; the gap was specific.**
  A systematic pass over layer `getStats()` implementations during this
  audit found error/stale reporting in place across the sampled layers.
  Guidance layers (Directions, Street Level, ALPR) are idle-by-design
  and correctly report guidance, not faults. Hardening effort belongs
  on F1/F3/F5, not on a blanket rewrite.
- **F3 — The road-network sync can still stall in silence.** Seen live
  Dec 15 alongside §1: the page status sat at "SYNCING ROAD NETWORK"
  indefinitely. The Overpass proxy serves stale under stall, but the
  _sync itself_ has no per-source state/age on the Sources tab.
  Follow-up below.
- **F4 — No health surface existed.** Fixed in PR #115 (Sources tab),
  including the NO DATA YET flag. It reads layer snapshots only;
  server-side pipes (sidecar, poller, watcher) are not rows yet —
  follow-up below.
- **F5 — Keyed sources mostly lack the configuration probe** that
  Overpass has. A missing/lapsed key reads as "no data," the §1 shape.
- **F6 — Last-good fallback exists in exactly two places** (Overpass
  proxy serve-stale; property report labeled degradation). Client
  layers otherwise drop to empty on fetch failure — with the error
  shown, which is the honest failure mode. Extending serve-stale to
  client layers is deliberately _not_ done here: stale data presented
  as live is the worse failure, and any extension must carry the age
  label the proxy's consumers get.

## 5. Named follow-ups (not built in this pass)

1. **Road-sync state row**: give the traffic/road sync a stats surface
   (last success, age, upstream state from the proxy) so it appears on
   the Sources tab like any other source. (F3)
2. **Server pipes as Sources rows**: sidecar status (`/api/property/
status` pattern generalized), Fire Wire poller last-run age, AIS
   watcher last-message age. (F4)
3. **Key probes for keyed layers**: status-route pattern from
   Overpass/Nominatim applied to OpenAQ, TomTom, FIRMS, AirNow; a
   rejected key must read as a configuration fault, not an empty map.
   (F5)
4. **Geocoder/router failure surfacing**: Photon and OSRM failures land
   in the consuming features' stats, the way osm_query's failures now
   land in OSM Places'. (F1, §3.1)
5. **Reported Vessels stats standard**: PR #109 carries the F1 standard
   at merge — submission and fetch failures visible in its stats.
6. **Sources tab auto-refresh**: the tab is a snapshot with a Refresh
   button; a slow poll while open (matching the Events tab's pattern)
   would make it a monitor. Deliberately left out of PR #115 to keep
   the surface simple and leak-free.

## 6. Keeping this current

When a source is added to `DATA_SOURCES.md`, add its failure row here
in the same PR: what breaks, how the app notices, the fail-safe or the
named follow-up. When a fail-safe ships, move its follow-up into
section 3's table. If a row in section 3 cannot be filled in, the
feature is not done — that is the whole point of the document.
