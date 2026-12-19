import test from 'node:test';
import assert from 'node:assert/strict';
import { createVesselLayer } from './index.js';
import { createRendering } from './rendering.js';
import { VISIBILITY_UPDATE_MS } from './policy.js';

// Vessels move only when a poll lands, so the layer must let the scene idle:
// it asks for frames for forced passes and one trailing frame after the camera
// stops, and never schedules a frame from a pass the camera did not cause.

const noop = () => {};

function setup() {
  let clock = 10_000;
  const requests = [];
  const holds = new Set();
  const timers = new Map();
  let nextTimer = 1;
  const layer = createVesselLayer({
    source: { getSnapshot: async () => ({ records: [] }) },
    services: {
      context: {
        clearSelectedEntityContextForLayer: noop,
        registerEntityContext: () => null,
      },
      trails: {
        createTrail: () => ({ setPositions: noop, clear: noop, destroy: noop }),
      },
      labels: {},
      picking: { unregisterPickOwner: noop },
      overlay: {
        setOverlayEntries: noop,
        setOverlaySourceVisible: noop,
        clearOverlaySource: noop,
      },
      geoid: {},
      sprites: {},
      focus: {
        focusNowMs: () => clock,
        getFocusTarget: () => null,
        focusPassIsNeeded: () => false,
        forgetSpriteFocus: noop,
      },
      worldFocus: {},
      render: {
        holdContinuousRender: (id) => holds.add(id),
        releaseContinuousRender: (id) => holds.delete(id),
        governorRequestRender: (reason) => requests.push(reason),
      },
    },
  });
  const camera = {
    positionWC: { x: 0, y: 0, z: 7_000_000 },
    heading: 0,
    pitch: -1.2,
    roll: 0,
  };
  layer.testing._setVesselStateForTest({ viewer: { camera, scene: {} } });
  layer.testing._setAisRuntimeForTest({
    now: () => clock,
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  const advance = (ms) => {
    clock += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at > clock) continue;
      timers.delete(id);
      timer.fn();
    }
  };
  const frame = () => layer.testing._runVisibilityPassForTest();
  return { layer, camera, requests, holds, timers, advance, frame };
}

test('a parked camera schedules no frames after the cadence pass', () => {
  const { requests, holds, timers, advance, frame } = setup();
  frame();
  for (let i = 0; i < 20; i += 1) {
    advance(100);
    frame();
  }
  assert.deepEqual(requests, []);
  assert.equal(timers.size, 0);
  assert.equal(holds.has('ais-vessels'), false);
});

test('a camera that stops inside the cadence gets exactly one trailing frame', () => {
  const { layer, camera, requests, timers, advance, frame } = setup();
  frame();
  advance(100);
  camera.heading = 0.5;
  frame();
  advance(100);
  frame();
  assert.equal(timers.size, 1, 'one trailing frame, not one per skipped pass');
  assert.equal(layer.testing._hasTrailingVisibilityPassForTest(), true);

  advance(VISIBILITY_UPDATE_MS);
  assert.deepEqual(requests, ['ais-vessels-visibility']);
  // The trailing frame runs the regular pass on the pose the camera stopped
  // on. Its own frames must not schedule another one.
  frame();
  for (let i = 0; i < 20; i += 1) {
    advance(100);
    frame();
  }
  assert.deepEqual(requests, ['ais-vessels-visibility']);
  assert.equal(timers.size, 0);
});

test('a forced pass requests its own frame', () => {
  const { layer, requests } = setup();
  layer.testing._runVisibilityPassForTest(true);
  assert.deepEqual(requests, ['ais-vessels-update']);
});

test('destroy cancels a pending trailing frame', (t) => {
  const originalDocument = globalThis.document;
  globalThis.document = { getElementById: () => null };
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  const { layer, camera, requests, timers, advance, frame } = setup();
  frame();
  advance(100);
  camera.heading = 0.5;
  frame();
  assert.equal(timers.size, 1);
  layer.destroy();
  assert.equal(timers.size, 0);
  advance(VISIBILITY_UPDATE_MS);
  assert.deepEqual(requests, []);
});

test('the preRender visibility pass runs on update frames only', () => {
  let updateFrame = false;
  let visibilityRuns = 0;
  const listeners = [];
  const viewer = {
    camera: {
      positionWC: { x: 0, y: 0, z: 7_000_000 },
      heading: 0,
      pitch: -1.2,
      roll: 0,
    },
    scene: {
      preRender: {
        addEventListener(fn) {
          listeners.push(fn);
          return () => {};
        },
      },
    },
  };
  const vesselState = {
    state: {
      viewer,
      feed: { enabled: true },
      records: { all: [] },
      lastVisibilityUpdate: -Infinity,
      lastFocusUpdate: 0,
      activeFocusCount: 0,
      preRenderRemover: null,
      trailingVisibilityTimer: null,
    },
    _lastCamPoseSig: '',
    _aisRuntime: { now: () => 10_000, setTimeout: noop, clearTimeout: noop },
    _vesselOverlayHost: {
      setEntries: () => {
        visibilityRuns += 1;
      },
      setVisible: noop,
    },
  };
  const rendering = createRendering({
    vesselState,
    services: {
      sprites: { registerSpriteCollection: noop },
      focus: {
        forgetSpriteFocus: noop,
        focusNowMs: () => 10_000,
        getFocusTarget: () => null,
        focusPassIsNeeded: () => false,
        advanceSpriteFocus: noop,
        focusAlphaNeedsWrite: () => false,
        spriteFocusAtRest: () => true,
      },
      render: {
        holdContinuousRender: noop,
        releaseContinuousRender: noop,
        governorRequestRender: noop,
        isUpdateFrame: () => updateFrame,
      },
    },
    parts: { queries: {}, tracking: {}, cards: {}, selection: {} },
    layer: {},
    options: {},
  });
  rendering.installRuntime(viewer);
  assert.equal(listeners.length, 1);
  listeners[0]();
  assert.equal(visibilityRuns, 0, 'skipped between update frames');
  updateFrame = true;
  listeners[0]();
  assert.equal(visibilityRuns, 1, 'runs on an update frame');
});
