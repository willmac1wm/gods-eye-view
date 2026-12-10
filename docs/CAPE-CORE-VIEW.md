# Cape Core — the simplified Cape May Dispatch view

Status: **LIVE** (launched Dec 9, 2026 on William's approval). Cape Core
is the first tile in the first-run mission menu (`cape-core` in
`src/firstRunExperience.js`, first button in
`src/ui/views/WelcomeView.vue`) and a shareable view definition
(`src/view/capeCore.js`, tests in `src/view/capeCore.test.mjs`). William
picked the tile placement: FIRST, ahead of Cape May Local.

## What it is

One clean view of Cape May County: the owner's standard camera (top-down
over Cape May Court House, 141.66 km — `CAPE_MAY_STARTUP_VIEW`, the same
camera a fresh visit now opens on) and only the core feeds that are
actually watched — the 18 keyless-audited layers
(`docs/SIMPLIFY-LIVE-VIEW-KEYLESS-AUDIT.md`):

| Group | Layers |
| --- | --- |
| Cape feeds | CAD incidents, dispatch radio, NWS alerts, Cape cameras, webcams, flood gauges, power outages, buoys, wind stations, TFRs, airport weather |
| Local / global core | Scanner calls, flights (ADS-B), weather radar, lightning, earthquakes, fire perimeters |
| Conditional | Vessels (AIS) — needs the free AISStream key; without it the layer degrades to its own honest "not set" row |

The view is expressed in the app's existing view system (`createView` /
share links), so it can be opened as a link or embedded (`?embed=1`) with
no new rendering path, and the first-run mission enables the same 18 ids
through the normal mission path.

## What is deliberately out

- **Paid/keyed providers.** TomTom incidents are excluded: provider
  spending caps are $0, and CAD already carries the county incident
  picture. NASA FIRMS (`local-firms`) needs a map key, so it is out too —
  the core set boots with no keys at all.
- **Anomaly detection on the map.** The AI situation layer, emergency
  composite, credibility scoring and the daily brief are not layers in
  this view. They keep running in the background and surface through
  alerts — quiet until something is actually wrong.
- **Niche/seasonal layers** (whale zones) and the staged draft's tides and
  marine warnings — the audited list governs — plus the other ~90 global
  layers. They stay one tap away in the full app; the core view is the
  county picture, not the planet.

## Client perspective

This is also the shape a future client (a marina, a township, a newsroom)
would be shown: their county, their incidents, weather and water,
cameras — no global clutter, no operator tooling, nothing that needs a
paid feed to keep running.
