# Simplify the live view — scope (Dec 9, 2026)

Status: SCOPED, NOT BUILT, NOT DEPLOYED. Prepared Dec 9, 2026 under William's
authorization (Cape Dispatch sequence step (a)): simplify the live view to the
core feeds he actually uses, provider spending caps $0 (free feeds only, no
paid provider calls), anomaly detection quiet in the background, and a possible
future client's perspective kept in mind — nothing client-facing goes live
without his sign-off.

## Why this is a scope first, not a blind flip

Fresh-boot default-on state in this repo is not one switch. It is decided
independently at several surfaces that must agree, and the repo's own tests pin
that agreement:

- `index.html` — the `active` / `visible` classes on layer controls are the
  fresh-boot UI state (the fresh-boot path skips restoration entirely).
- Each layer's own initializer (e.g. the flight layers' `_models3dEnabled`,
  mirrored in `src/ui/` and pinned in `src/data/layerState.test.mjs`).
- `src/ui/visualPresets.js` — the preset definitions the first-run experience
  applies.
- `src/data/layerState.js` — the codec defaults / `absentValue` rules: a
  default flip must NOT rewrite what an existing share link means (see the
  `models3d` comment in that file — ON had to be written explicitly because
  omission historically meant OFF).

Flipping any one surface alone ships a UI that disagrees with its own engine
and breaks the pinned tests in `src/reasonableDefaults.test.mjs` and
`src/data/layerState.test.mjs`. The build step below therefore changes all
surfaces together and updates the pins in the same commit.

## Core set (default ON in the simplified live view)

Cape May County operational picture — the feeds William actually uses:

- Cape feeds (`src/layers/capeDispatch/`): cape-cad, cape-radio, cape-nws,
  cape-cameras / cape-webcams, cape-flood, cape-outages, cape-buoys,
  cape-wind, cape-tfrs, cape-airports
- Local panel + scanner calls, radar flood, news sidecar (`/news`,
  `/api/news/*`, `/api/alerts`)
- flights (ADS-B, free sources only), ais-live-vessels (free AIS only)
- weather-radar, weather-lightning, earthquakes, fire-perimeters (FIRMS —
  free, already configured)

## Everything else (default OFF, still available in the Layers panel)

All other registered layers stay registered and user-toggleable — this is a
default-state change, not a layer removal (removal would touch the token
ledger, catalog counts, i18n, and voice manifest per AGENTS.md "Adding a data
layer" in reverse, and would break existing share links). Examples: satellites
dense catalog, cctv world catalogs, bikeshare, transit world feeds, alpr,
military-awareness extras, bhote-koshi event layers, recent-imagery,
street-level, telegeography cables, rocket launches, wind models.

## Provider spending caps — $0

- No paid provider may be called by the simplified view. Layers whose only
  source is a paid/keyed provider default OFF.
- Gemini / OpenAI / Google keys: the simplified view must boot and run with
  those keys absent; voice/AI surfaces degrade quietly, they do not error
  into the main view.
- Provider-side budget caps remain William's console step (already recorded
  as an ongoing operation in PUBLIC-LAUNCH-SECURITY.md) — this scope does
  not claim they are set.

## Anomaly detection — quiet in the background

- `src/data/analystEngine.js` keeps running server/background-side; the
  simplified view does not surface analyst/anomaly panels, badges, or
  interruptions in the default layout. Findings stay available behind the
  existing non-default surfaces.

## Build steps (next run, in order)

1. Enumerate the current fresh-boot ON set from `index.html` +
   `visualPresets.js` + layer initializers; diff against the core set above.
2. Flip the non-core initializers OFF at every surface together; add the
   matching `absentValue` entries in `layerState.js` so existing share
   links keep their authored meaning.
3. Update the pins in `reasonableDefaults.test.mjs` /
   `layerState.test.mjs` in the same commit — never delete a pin.
4. Run: `npm run format:check`, `npm run check:boundaries`,
   `TZ=UTC npm test`, `npm run build`. Record results in PROGRESS.md.
5. STOP before any push/PR/deploy — deploy is William's separate go-ahead
   via `scripts/legion/deploy.ps1` only.

## Client perspective note

A future client sees the same simplified default: county operational picture
first, everything else one deliberate toggle away. No client-facing wording,
branding, or access change is part of this scope.
