import test from 'node:test';
import assert from 'node:assert/strict';
import { createRendering } from './rendering.js';
import { worldClock } from '../../time/worldClock.js';

function makeSatellitesFixture({ updateFrame }) {
  let propagated = 0;
  let denseTicks = 0;
  const point = { position: null };
  const state = {
    _enabled: true,
    _trackedNorad: null,
    _cockpitSubjectNorad: null,
    _params: { showPoints: true, showOrbits: false },
    _lastPropagation: 0,
    _lastRingRotation: 0,
    _lastFocusUpdate: 0,
    _activeFocusCount: 0,
    _catalog: new Map([[25544, { group: 'core', satrec: {} }]]),
    _points: new Map([[25544, point]]),
    _orbitPaths: new Map(),
    now: () => worldClock.now(),
  };
  const rendering = createRendering({
    state,
    services: {
      render: { isUpdateFrame: () => updateFrame.now },
      focus: {
        focusNowMs: (ms) => ms,
        getFocusTarget: () => null,
        focusPassIsNeeded: () => false,
        nearFarScalarValueAtDistance: () => 1,
        advanceSpriteFocus: () => ({
          factor: 1,
          active: false,
          transitioning: false,
        }),
        focusAlphaNeedsWrite: () => false,
      },
    },
    parts: {
      orbits: {
        propagatePosition() {
          propagated += 1;
          return { longitude: 0, latitude: 0, altitude: 400_000 };
        },
        orbitFrameModelMatrix() {},
      },
      catalog: {
        _propagateDenseChunk() {
          denseTicks += 1;
        },
      },
      tracking: { _getTrackedFramePosition: () => null },
      cockpit: { _syncCockpitSubjectVisuals() {} },
    },
    source: {},
  });
  return {
    rendering,
    state,
    counts: () => ({ propagated, denseTicks }),
  };
}

test('satellites preRender tick runs on update frames only, and moves at once on a clock seek', (t) => {
  const updateFrame = { now: false };
  const { rendering, counts } = makeSatellitesFixture({ updateFrame });
  rendering._listenToClock();
  t.after(() => {
    rendering._stopListeningToClock();
    worldClock.goLive();
  });

  rendering._preRenderTick();
  assert.deepEqual(
    counts(),
    { propagated: 0, denseTicks: 0 },
    'skipped between update frames',
  );

  // A hand seek bypasses the off-frame skip and propagates immediately.
  worldClock.seek(Date.now() - 3_600_000);
  rendering._preRenderTick();
  assert.deepEqual(
    counts(),
    { propagated: 1, denseTicks: 1 },
    'a clock seek updates at once',
  );

  // Subsequent off-frames stay skipped until the next update frame.
  rendering._preRenderTick();
  assert.deepEqual(
    counts(),
    { propagated: 1, denseTicks: 1 },
    'held still again between update frames',
  );

  updateFrame.now = true;
  rendering._preRenderTick();
  assert.equal(counts().denseTicks, 2, 'resumes on an update frame');
});
