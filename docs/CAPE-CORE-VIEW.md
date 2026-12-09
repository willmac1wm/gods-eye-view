# Cape Core — the simplified Cape May Dispatch view

Status: **STAGED, NOT LIVE.** Built 2026-12-09 on branch `fix/cape-core-view`
(`src/view/capeCore.js`, tests in `src/view/capeCore.test.mjs`). Nothing on
capemaydispatch.com changes until William signs off and a deploy is approved
separately.

## What it is

One clean view of Cape May County: the camera the app already starts on
(38.935, -74.91, 45 km, looking down) and only the core feeds that are
actually watched — 16 layers:

| Group | Layers |
| --- | --- |
| Incidents | CAD incidents, scanner calls, dispatch radio |
| Weather & water | NWS alerts, marine warnings, flood gauges, tides, buoys, wind stations, airport weather, weather radar |
| Infrastructure | Power outages |
| Eyes | Cape cameras, webcams, flights (ADS-B), vessels (AIS) |

The view is expressed in the app's existing view system (`createView` /
share links), so it can be opened as a link or embedded (`?embed=1`) with no
new rendering path.

## What is deliberately out

- **Paid/keyed providers.** TomTom incidents are excluded: provider spending
  caps are $0, and CAD already carries the county incident picture. Every
  layer in the core list runs on a free feed.
- **Anomaly detection on the map.** The AI situation layer, emergency
  composite, credibility scoring and the daily brief are not layers in this
  view. They keep running in the background and surface through alerts —
  quiet until something is actually wrong.
- **Niche/seasonal layers** (local TFRs, whale zones) and the other ~90
  global layers. They stay one tap away in the full app; the core view is
  the county picture, not the planet.

## Client perspective

This is also the shape a future client (a marina, a township, a newsroom)
would be shown: their county, their incidents, weather and water, cameras —
no global clutter, no operator tooling, nothing that needs a paid feed to
keep running. **Nothing client-facing goes live without William's sign-off**;
this document and the view definition are the staging step only.

## Going live later (not done here)

1. William reviews this list and the exclusions.
2. On his go-ahead: surface the view (start view / a "Cape Core" entry /
   embed page for a client), build, and deploy via
   `scripts/legion/deploy.ps1` under the normal per-launch approval.
