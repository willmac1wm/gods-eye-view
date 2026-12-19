import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from 'cesium';
import { createState } from './state.js';
import { createStyle } from './style.js';
import { createModel } from './model.js';
import { createAnimation } from './animation.js';
import { createRetention } from './retention.js';
import {
  createControls,
  trafficBracketAlphaForAltitude,
} from './controls.js';

function makeFixture(t) {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const state = createState({ services: {} });
  state._enabled = true;
  state._liveMode = true;
  state._pointCollection = new C.PointPrimitiveCollection();
  const camera = {
    positionCartographic: { latitude: 0, longitude: 0, height: 160 },
  };
  state._viewer = { camera, scene: {} };
  const parts = {
    rendering: {
      removeHeatLines() {},
      rebuildHeatLines() {},
      visibleRoadsForAltitude: (roads) => roads,
    },
  };
  const ctx = {
    state,
    services: {
      render: { holdContinuousRender() {}, releaseContinuousRender() {} },
    },
    parts,
    source: { getFlowSessionStats: () => ({ tilesFetched: 0 }) },
  };
  parts.style = createStyle(ctx);
  parts.model = createModel(ctx);
  parts.animation = createAnimation(ctx);
  parts.retention = createRetention(ctx);
  parts.controls = createControls(ctx);

  const [road] = parts.model
    .parseRoads({
      roads: [
        {
          type: 'primary',
          oneway: 1,
          coordinates: [
            [-74.92, 38.94],
            [-74.91, 38.94],
          ],
          flow: { level: 0.95, closure: false },
        },
      ],
    })
    .map((r) => {
      r.waypoints = r.coords.map(([lon, lat]) =>
        C.Cartesian3.fromDegrees(lon, lat, 10),
      );
      r.segmentDist = r.waypoints
        .slice(1)
        .map((p, i) => C.Cartesian3.distance(r.waypoints[i], p));
      return r;
    });

  t.after(() => {
    parts.animation.clearDots();
    state._pointCollection.destroy();
  });

  return {
    state,
    parts,
    camera,
    road,
    advance(ms) {
      now += ms;
    },
  };
}

test('trafficBracketAlphaForAltitude follows the 600 m -> 2400 m AGL curve with crisp floor', () => {
  assert.equal(trafficBracketAlphaForAltitude('veh_jam', 200), 1.0);
  assert.equal(trafficBracketAlphaForAltitude('veh_slow', 200), 0.96);
  assert.equal(trafficBracketAlphaForAltitude('veh_free', 200), 0.92);
  assert.equal(trafficBracketAlphaForAltitude('veh_nodata', 200), 0.78);
  assert.equal(trafficBracketAlphaForAltitude(undefined, 200), 0.88);
  assert.equal(trafficBracketAlphaForAltitude('veh_jam', 2400), 0.88);
  assert.equal(trafficBracketAlphaForAltitude('veh_slow', 2400), 0.72);
  assert.equal(trafficBracketAlphaForAltitude('veh_free', 3000), 0.58);
  assert.equal(trafficBracketAlphaForAltitude('veh_nodata', 3000), 0.48);
  assert.equal(trafficBracketAlphaForAltitude(undefined, 3000), 0.56);
  const mid = trafficBracketAlphaForAltitude('veh_free', 1500);
  assert.ok(mid > 0.58 && mid < 0.92, `expected mid taper, got ${mid}`);
});

test('street traffic emits unified landscape frames across street and city altitudes with AGL awareness and zero dark casing', (t) => {
  const f = makeFixture(t);
  f.parts.animation.spawnDotsForRoad(f.road, 500, 1);
  const dot = f.state._dots[0];
  dot.segIdx = 0;
  dot.t = 0.25;

  // Mid/city zoom (1,800 m AGL): frames stay immediately visible with crisp landscape proportions.
  f.camera.positionCartographic.height = 1800;
  const farDetected = f.parts.controls.methods.getDetectableObjects();
  assert.equal(farDetected.length, 1);
  assert.equal(farDetected[0].bracketShape, 'frame');
  assert.equal(farDetected[0].bracketCasing, false);
  assert.ok(
    farDetected[0].bracketHalfWidth > farDetected[0].bracketHalfHeight,
    'mid-altitude frame keeps crisp landscape proportion',
  );
  assert.ok(
    farDetected[0].bracketAlpha >= 0.58,
    `mid-altitude free-flow frame stays visibly boxed (got ${farDetected[0].bracketAlpha})`,
  );

  // Close street zoom (160 m AGL): full near tier alpha and zero dark casing.
  f.camera.positionCartographic.height = 160;
  const near = f.parts.controls.methods.getDetectableObjects()[0];
  assert.equal(near.bracketShape, 'frame');
  assert.equal(near.bracketCasing, false);
  assert.equal(near.bracketAlpha, 0.92);
  assert.ok(near.bracketHalfWidth > near.bracketHalfHeight);

  // Under NVG/FLIR/CRT presets, bracketCasing remains false and frame shape stays set.
  f.state._stylePreset = 'nvg';
  const nvgFrame = f.parts.controls.methods.getDetectableObjects()[0];
  assert.equal(nvgFrame.bracketCasing, false);
  assert.equal(nvgFrame.bracketShape, 'frame');

  // Elevated cities (e.g. Denver 1,600 m ground, camera at 1,660 m ellipsoid = 60 m AGL)
  // use AGL so street frames stay full-alpha without dark casing.
  f.state._stylePreset = 'normal';
  f.state._viewHeightEstimate = 1600;
  f.camera.positionCartographic.height = 1660;
  const denver = f.parts.controls.methods.getDetectableObjects()[0];
  assert.equal(denver.bracketShape, 'frame');
  assert.equal(denver.bracketCasing, false);
  assert.equal(denver.bracketAlpha, 0.92);
});

test('vehicle detection frames stay locked 1:1 to moving vehicles across animation ticks without re-querying detection', (t) => {
  const f = makeFixture(t);
  f.parts.animation.spawnDotsForRoad(f.road, 500, 1);
  const dot = f.state._dots[0];
  dot.segIdx = 0;
  dot.t = 0.25;
  dot.direction = 1;
  dot.stoppedUntil = 0;

  // Query detection once to acquire the live entry.position reference.
  const entries = f.parts.controls.methods.getDetectableObjects();
  const entry = entries.find((e) => e.sourceId === dot.id);
  assert.ok(entry, 'expected detectable vehicle frame entry');
  assert.equal(entry.bracketShape, 'frame');
  assert.equal(entry.bracketCasing, false);
  assert.equal(
    entry.position,
    dot.point.position,
    'vehicle frame references live point position directly',
  );

  const startPos = { ...dot.point.position };

  // Advance animation 112 ms WITHOUT calling getDetectableObjects() again.
  for (let step = 0; step < 7; step++) {
    f.advance(16);
    f.parts.animation.animate();
  }
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const vehicleTravel = dist(startPos, dot.point.position);
  const cachedFrameTravel = dist(startPos, entry.position);
  assert.ok(
    vehicleTravel > 0.5,
    `expected vehicle to travel over 112 ms, got ${vehicleTravel} m`,
  );
  assert.ok(
    Math.abs(cachedFrameTravel - vehicleTravel) < 1e-6,
    `cached frame travel (${cachedFrameTravel} m) must match vehicle travel (${vehicleTravel} m) without re-querying detection`,
  );
});
