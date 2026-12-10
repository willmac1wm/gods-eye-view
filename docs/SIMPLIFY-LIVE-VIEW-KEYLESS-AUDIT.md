# Simplify the live view — build step 2a: keyless audit + proposed core mission (Dec 9, 2026)

Status: AUDIT DONE; step 2b CODED and LAUNCHED Dec 9, 2026. William
approved the launch and picked the tile placement — FIRST — the same
evening, so the owner decision at the bottom of this file is resolved.
The mission ships as `cape-core`, the first entry in `FIRST_RUN_MISSIONS`
(`src/firstRunExperience.js`) with the first tile in
`src/ui/views/WelcomeView.vue`, and `src/view/capeCore.js` carries the
same 18-id list as the shareable view definition. Prepared Dec 9, 2026
under William's authorization (Cape Dispatch sequence step (a));
companions: `docs/SIMPLIFY-LIVE-VIEW-SCOPE.md`,
`docs/SIMPLIFY-LIVE-VIEW-ENUMERATION.md`.

## Proposed core mission layer list (18 ids, all verified registered)

Cape feeds — all in `createCapeLayers()` (`src/layers/capeDispatch/layers.js`),
all served keyless through the in-app `/api/cape/*` quiet store
(DATA_SOURCES.md, Cape May Dispatch / Fire Wire row):

- `cape-cad`, `cape-radio`, `cape-nws`, `cape-cameras`, `cape-webcams`,
  `cape-flood`, `cape-outages`, `cape-buoys`, `cape-wind`, `cape-tfrs`,
  `cape-airports`

Local / global core:

- `scanner-calls` — same Fire Wire in-app store, keyless.
- `flights` — OpenSky anonymous by default + adsb.lol fallback, keyless
  (DATA_SOURCES.md flights notes).
- `weather-radar` — keyless public radar sources (`src/layers/weather/`).
- `weather-lightning` — NOAA nowCOAST lightning density, explicitly
  "Keyless" in DATA_SOURCES.md.
- `earthquakes` — USGS, U.S. public domain, keyless.
- `fire-perimeters` — NIFC WFIGS (`src/layers/perimeters/index.js`,
  `source: 'NIFC WFIGS'`), keyless. **Correction to the scope doc:** the
  scope wrote "fire-perimeters (FIRMS)"; this layer is not FIRMS. The
  FIRMS layer is `local-firms`, whose module declares
  `requiresKeyId: 'firms'` (`src/layers/firms/queries.js`) — it is
  therefore EXCLUDED from the core mission (see below).
- `ais-live-vessels` — the one conditional entry (see below).

## Excluded, with reasons

- `cape-tomtom` — paid provider (TomTom). The $0 provider cap excludes it
  even though it sits in the same Cape feed family. (Consistent with the
  Dec 9 "Cape Core" note in memory: TomTom excluded.)
- `cape-whales` — registered Cape feed but not in William's core set in
  the scope; stays a manual toggle.
- `local-firms` — requires a FIRMS map key. Keyless it degrades honestly
  on its own layer row (the environmental mission documents the same
  pattern), but a core mission whose promise is "$0, boots with no keys"
  must not include a key-required layer. Stays in `environmental`.
- Everything else registered — unchanged from the scope: default OFF,
  still registered and toggleable, no layer removal.

## The one conditional entry: AIS

`ais-live-vessels` needs `AISSTREAM_API_KEY` (a free AISStream key, no
paid tier). Without it the feed reports "AISSTREAM_API_KEY is not set"
honestly (`src/data/aisWatchdog.js`, pinned in its tests) rather than
erroring into the view — the same fully-configured-experience pattern the
owner already accepted for FIRMS in the `environmental` mission
(2026-08-23 ruling recorded in `src/firstRunExperience.js`). Production
has the AISStream key configured per the Dec 9 run history, so on the
live site this layer delivers; on a keyless checkout it degrades to its
own honest row. Recommendation: INCLUDE it, with the mission subcopy
never promising vessels unconditionally.

No Gemini / OpenAI / Google key is touched by any id above: the mission
boots and runs with those keys absent, satisfying the scope's $0 cap.

## What coding step 2b actually requires (verified against the code)

1. A new entry in `FIRST_RUN_MISSIONS` (`src/firstRunExperience.js`),
   `kind: 'globe'`, framed on Cape May County, `layerIds` = the 18 ids
   above, enables at `origin: 'user'` through the existing
   `runFirstRunChoice` path. `regionalMissionLayerIds` needs no change
   (it only strips `local-firms`, which is not in this list).
2. A tile in `src/ui/views/WelcomeView.vue` (`data-first-run-choice`),
   with subcopy naming what the tile turns on.
3. Pin updates in `src/firstRunExperience.test.mjs` — the mission-key
   list, the markup tile count (currently pinned at 5), and the menu
   order (currently pinned as the owner's order: cape-may-local,
   contacts, space-missions, environmental, explore). Pins are updated,
   never deleted.
4. Checks: `npm run format:check`, `npm run check:boundaries`,
   `TZ=UTC npm test`, `npm run build`. STOP before push/PR/deploy.

## The one owner decision blocking step 2b — RESOLVED Dec 9, 2026

The first-run menu order is OWNER-PINNED in tests ("the menu is Cape May
local, then the four owner-ordered missions"). Adding a core-ops tile
changes that menu — placement (first tile? after cape-may-local?) and
its name/subcopy are client-facing first-run UX, which William's Dec 9
authorization explicitly keeps subject to his sign-off before anything
goes live. William gave both the sign-off and the deploy go-ahead the
same evening: the Cape Core tile goes FIRST, ahead of Cape May Local,
and the pins were updated (never deleted) to the new owner order:
cape-core, cape-may-local, contacts, space-missions, environmental,
explore.
