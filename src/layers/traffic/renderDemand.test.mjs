import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnimation } from './animation.js';

test('traffic render demand follows animated population and jam lines across empty, disable and re-enable', () => {
  const calls = [];
  const state = { _enabled: true, _dots: [], _motion: { rebuilds: 0 } };
  const animation = createAnimation({
    state,
    services: {
      render: {
        holdContinuousRender: (id) => calls.push(['hold', id]),
        releaseContinuousRender: (id) => calls.push(['release', id]),
      },
    },
    parts: {
      retention: { clear() {} },
      rendering: {
        removeHeatLines() {
          state._heatJamPrim = null;
        },
      },
    },
  });
  animation.syncRenderDemand();
  assert.deepEqual(calls, []);
  state._dots.push({});
  animation.syncRenderDemand();
  animation.syncRenderDemand();
  assert.deepEqual(calls, [['hold', 'traffic']]);
  animation.clearDots();
  assert.deepEqual(calls.at(-1), ['release', 'traffic']);
  state._heatJamPrim = {};
  animation.syncRenderDemand();
  assert.deepEqual(calls.at(-1), ['hold', 'traffic']);
  state._enabled = false;
  animation.syncRenderDemand();
  assert.deepEqual(calls.at(-1), ['release', 'traffic']);
  state._enabled = true;
  animation.clearDots();
  assert.equal(state._renderHeld, false);
  state._dots.push({});
  animation.syncRenderDemand();
  assert.equal(state._renderHeld, true);
});

test('traffic animate skips work between update frames and runs on update frames', () => {
  let updateFrame = false;
  let eased = 0;
  const state = {
    _enabled: true,
    _renderHeld: true,
    _dots: [],
    _lastAnimTime: 0,
    _motion: { rebuilds: 0 },
  };
  const animation = createAnimation({
    state,
    services: {
      render: {
        holdContinuousRender() {},
        releaseContinuousRender() {},
        isUpdateFrame: () => updateFrame,
      },
    },
    parts: {
      retention: {
        clear() {},
        easeHeights() {
          eased += 1;
        },
      },
      rendering: {
        retireHeatLines() {},
        removeHeatLines() {},
      },
    },
  });
  state._dots.push({
    recycle: false,
    direction: 1,
    segIdx: 0,
    numSegments: 1,
    t: 0.5,
    mps: 10,
    baseMps: 10,
    segmentDist: [100],
    waypoints: [
      { x: 0, y: 0, z: 0 },
      { x: 100, y: 0, z: 0 },
    ],
    born: 0,
    retiring: 0,
    nominalSize: 5,
    stoppedUntil: 0,
    creep: null,
    point: { pixelSize: 5, position: { x: 0, y: 0, z: 0 } },
  });
  state._scratchLerp = { x: 0, y: 0, z: 0 };
  animation.animate();
  assert.equal(eased, 0, 'skipped between update frames');
  updateFrame = true;
  animation.animate();
  assert.equal(eased, 1, 'runs on an update frame');
});
