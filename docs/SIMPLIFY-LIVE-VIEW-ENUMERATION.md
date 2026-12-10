# Simplify the live view — build step 1: fresh-boot ON enumeration (Dec 9, 2026)

Status: STEP 1 DONE, steps 2–5 NOT DONE. Prepared Dec 9, 2026 under William's
authorization (Cape Dispatch sequence step (a)); companion to
`docs/SIMPLIFY-LIVE-VIEW-SCOPE.md`. Nothing here is pushed, merged, or deployed.

## Headline finding — the fresh-boot layer ON set is EMPTY

The scope assumed a set of layers boots ON and must be flipped OFF. Verified
in code this run: **no data layer is ON at a fresh boot.**

- `src/data/lifecycle.js` `_registerLayer()`: every registered layer starts
  `enabled: false`, `lifecycleState: 'disabled'`.
- `src/data/layerState.js` `createDefaultLayerState()`:
  `enabledLayerIds: []`.
- `src/data/layerStateCoordinator.js` `start()`: with no share payload and
  no stored state, `selected` is null and it returns early — restoration
  never runs, so nothing pushes a default into the layers (this early return
  is itself pinned in `src/data/layerState.test.mjs`, the fresh-boot 3D test).
- Every layer module initializer examined declares its own state OFF
  (`let _enabled = false` / `layerState._enabled = false` /
  `let enabled = false` — capeDispatch, earthquakes, firms, cctv, etc.).
- `src/firstRunExperience.js` header, verbatim policy: "The map deliberately
  does not auto-enable live feeds on every visit: doing so would spend
  optional API quotas, surprise returning operators, and fight share links."

So there is nothing to flip OFF at the layer level. The scope's core set is
already the *available* set; what a first-time visitor actually gets ON is
decided by the surfaces below.

## What IS on at a fresh boot (the real diff targets)

1. **Reasonable defaults** (`src/reasonableDefaults.test.mjs` pins them;
   `src/ui/visualPresets.js` `GLOBAL_POST_DEFAULTS`): detection ON,
   Dense @ 75%, fade 7%, outside opacity 1%; Scope ON at 100% feather;
   3D aircraft models ON in `proximity` mode (codec default in
   `layerState.js` with `absentValue: false`, both flight layers'
   `_models3dEnabled = true`, the DISPLAY rail, and the rendered
   DisplayPanel markup all agree — pinned together in one test).
2. **First-run missions** (`FIRST_RUN_MISSIONS`, opt-in only — nothing here
   fires until the visitor picks a tile): `cape-may-local` (weather-radar,
   weather-cyclones, traffic, transit, cctv, scanner-calls, air-quality —
   note: NOT the cape-* feeds, NOT flights/AIS), `environmental`
   (earthquakes, local-firms; `regionalMissionLayerIds` strips local-firms
   in the Cape region), `contacts` and `space-missions` (context modes).
3. **Transit sub-feeds**: `src/data/transitFeeds.js` — many feeds carry
   `defaultEnabled: true`, but that only matters inside the transit layer,
   which itself boots OFF.
4. **Analyst engine**: `src/data/analystEngine.js` is constructed lazily
   inside the voice actions (`src/voice/gevActions.js`) — it is not a
   default-layout panel. "Quiet in the background" is already its state in
   the default view; no change needed there unless a build step adds one.

## Diff against the scope's core set

- Core cape-* feeds, flights, AIS, weather-radar/lightning, earthquakes,
  FIRMS: all registered, all OFF at boot, all one toggle (or one mission
  pick) away. The simplified view therefore cannot be a layer-default flip.
- The honest build options for step 2 are now:
  (a) a new first-run mission / default mission that enables exactly the
      core set at `origin: 'user'` (the firstRunExperience pattern — the
      only existing mechanism that turns layers on for a new visitor), or
  (b) a stored-default change in the coordinator (new mechanism; touches
      the share-link / legacy-share contracts and their pins — higher risk).
- Option (a) matches the repo's own stated policy (no auto-enable spending
  quotas; explicit choice) and keeps every existing pin intact. It is the
  recommended step-2 route, subject to William's sign-off because it is
  client-facing first-run UX.
- $0 provider caps: unchanged from the scope — the simplified view must
  boot with Gemini/OpenAI/Google keys absent; the cape-may-local mission
  is already documented "Every id here is keyless", and a core-set mission
  must be audited the same way before it is written (FIRMS reads
  key-required honestly on its layer row when no key is configured).

## Next

Step 2 (revised): draft the core-set first-run mission on this branch,
keyless-audit its layer list against the scope's core set, run the scope's
step-4 checks, and STOP before push/PR/deploy.
