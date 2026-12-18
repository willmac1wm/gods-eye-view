import test from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import { createTrafficLayer } from './index.js';
import { createAnimation } from './animation.js';

function makeTrafficSource() {
  return {
    roadModes: ['tomtom'],
    getStatus: async () => ({ hasKey: true }),
    requestRoads: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        roads: [
          {
            type: 'motorway',
            coords: [
              [-122.42, 37.77],
              [-122.41, 37.77],
              [-122.4, 37.77],
            ],
            flow: { level: 0.45, closure: false },
          },
        ],
        roadSource: 'TomTom',
        roadMode: 'tomtom',
        replace: true,
      }),
    }),
    fetchFlowForBounds: async () => [],
    fetchFlowDetail: async () => ({
      segments: [],
      partial: false,
      stale: false,
      oldestTileAt: null,
    }),
    getFlowSessionStats: () => ({}),
    resetFlowTileCache: () => {},
  };
}

function makeEvent() {
  const listeners = new Set();
  return {
    addEventListener(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    removeEventListener(fn) {
      listeners.delete(fn);
    },
  };
}

function makeViewer(heightM) {
  const primitivesList = [];
  const groundPrimitivesList = [];
  const preRender = makeEvent();
  const postRender = makeEvent();
  const changed = makeEvent();
  const moveEnd = makeEvent();
  const pos = Cesium.Cartesian3.fromDegrees(-122.41, 37.77, heightM);
  const viewer = {
    canvas: { clientWidth: 800, clientHeight: 600, width: 800, height: 600 },
    camera: {
      positionWC: pos,
      positionCartographic: Cesium.Cartographic.fromDegrees(
        -122.41,
        37.77,
        heightM,
      ),
      percentageChanged: 0.05,
      computeViewRectangle: () =>
        Cesium.Rectangle.fromDegrees(-122.43, 37.76, -122.39, 37.78),
      pickEllipsoid: () => Cesium.Cartesian3.fromDegrees(-122.41, 37.77, 0),
      changed,
      moveEnd,
    },
    scene: {
      canvas: { clientWidth: 800, clientHeight: 600, width: 800, height: 600 },
      globe: { show: true },
      primitives: {
        length: 0,
        add(p) {
          primitivesList.push(p);
          this.length = primitivesList.length;
          return p;
        },
        remove(p) {
          const i = primitivesList.indexOf(p);
          if (i >= 0) primitivesList.splice(i, 1);
          this.length = primitivesList.length;
          return true;
        },
      },
      groundPrimitives: {
        add(p) {
          groundPrimitivesList.push(p);
          return p;
        },
        remove(p) {
          const i = groundPrimitivesList.indexOf(p);
          if (i >= 0) groundPrimitivesList.splice(i, 1);
          return true;
        },
      },
      preRender,
      postRender,
      requestRender() {},
    },
  };
  return { viewer, primitivesList };
}

test('createTrafficLayer exposes detail opacity, readiness, and hold hooks without changing Core defaults', (t) => {
  let held = true;
  let changeCalls = 0;
  const { viewer, primitivesList } = makeViewer(3000);
  const renderCalls = [];
  const layer = createTrafficLayer({
    source: makeTrafficSource(),
    services: {
      credits: { showOsmCredit() {}, hideOsmCredit() {} },
      render: {
        holdContinuousRender: (id) => renderCalls.push(['hold', id]),
        releaseContinuousRender: (id) => renderCalls.push(['release', id]),
      },
      ground: { groundFloorAt: () => 0 },
    },
    detailHooks: {
      activationAltitude: 8960,
      shouldHoldDetail: (alt) => held && alt <= 18_000,
      onDetailChange: () => {
        changeCalls += 1;
      },
    },
  });

  t.after(() => {
    held = false;
    layer.destroy(viewer);
  });

  layer.init(viewer);
  layer.enable(viewer);

  assert.equal(typeof layer.setDetailOpacity, 'function');
  assert.equal(typeof layer.hasDetailContent, 'function');
  assert.equal(typeof layer.getDetailState, 'function');
  assert.equal(typeof layer.clearDetail, 'function');

  const pointCollection = primitivesList[0];
  assert.ok(pointCollection);

  assert.equal(layer.setDetailOpacity(0), true);
  assert.equal(pointCollection.show, false);

  assert.equal(layer.setDetailOpacity(0.65), true);
  assert.equal(pointCollection.show, true);

  const state = layer.getDetailState();
  assert.equal(state.hasDetail, false);
  assert.equal(state.dotCount, 0);

  layer.clearDetail();
  assert.ok(changeCalls >= 1);
});

test('traffic render demand idles while detail opacity is cross-faded invisible', () => {
  const calls = [];
  const state = {
    _enabled: true,
    _showDots: true,
    _detailOpacity: 1,
    _dots: [{}],
    _motion: { rebuilds: 0 },
  };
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
      rendering: { removeHeatLines() {} },
    },
  });

  animation.syncRenderDemand();
  assert.deepEqual(calls, [['hold', 'traffic']]);

  state._detailOpacity = 0;
  animation.syncRenderDemand();
  assert.deepEqual(calls, [
    ['hold', 'traffic'],
    ['release', 'traffic'],
  ]);

  state._detailOpacity = 0.5;
  animation.syncRenderDemand();
  assert.deepEqual(calls, [
    ['hold', 'traffic'],
    ['release', 'traffic'],
    ['hold', 'traffic'],
  ]);
});
