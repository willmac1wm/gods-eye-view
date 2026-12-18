import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FRAME_RATE,
  installRenderGovernor,
  holdContinuousRender,
  releaseContinuousRender,
  governorRequestRender,
  getRenderGovernorDiagnostics,
  setFrameRateCap,
  frameRateCap,
  isHeldByOther,
  isUpdateFrame,
  updateFrameTime,
  updateFrameNow,
  uninstallRenderGovernor,
  _resetRenderGovernorForTest,
} from './renderGovernor.js';

function makeEvent() {
  const listeners = new Set();
  return {
    addEventListener(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    raiseEvent(...args) {
      for (const cb of [...listeners]) cb(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}

function makeViewer({ withCamera = false } = {}) {
  const calls = { requestRender: 0 };
  const preUpdate = makeEvent();
  const scene = {
    requestRenderMode: false,
    maximumRenderTimeChange: 0,
    preUpdate,
    requestRender() {
      calls.requestRender += 1;
    },
  };
  const camera = withCamera
    ? {
        moveStart: makeEvent(),
        moveEnd: makeEvent(),
        positionWC: { x: 0, y: 0, z: 7_000_000 },
        directionWC: { x: 0, y: 0, z: -1 },
      }
    : undefined;
  const viewer = camera ? { scene, camera } : { scene };
  return { viewer, scene, camera, preUpdate, calls };
}

beforeEach(() => _resetRenderGovernorForTest());

test('install with zero holds enters idle mode and pins maximumRenderTimeChange', () => {
  const { viewer, scene } = makeViewer();
  installRenderGovernor(viewer);
  assert.equal(scene.requestRenderMode, true);
  assert.equal(scene.maximumRenderTimeChange, Infinity);
  assert.equal(getRenderGovernorDiagnostics().mode, 'idle');
});

test('a hold flips to continuous; releasing the last hold returns to idle with a settling frame', () => {
  const { viewer, scene, calls } = makeViewer();
  installRenderGovernor(viewer);
  const settleBaseline = calls.requestRender;
  holdContinuousRender('flights');
  assert.equal(scene.requestRenderMode, false);
  assert.equal(getRenderGovernorDiagnostics().mode, 'continuous');
  releaseContinuousRender('flights');
  assert.equal(scene.requestRenderMode, true);
  // Entering idle renders one settling frame.
  assert.equal(calls.requestRender, settleBaseline + 1);
});

test('holds are identity-keyed: double-hold cannot leak, double-release cannot corrupt', () => {
  const { viewer, scene } = makeViewer();
  installRenderGovernor(viewer);
  holdContinuousRender('traffic');
  holdContinuousRender('traffic');
  releaseContinuousRender('traffic');
  assert.equal(scene.requestRenderMode, true, 'single release clears an idempotent double-hold');
  releaseContinuousRender('traffic');
  releaseContinuousRender('never-held');
  assert.equal(scene.requestRenderMode, true);
});

test('mode stays continuous until the LAST holder releases', () => {
  const { viewer, scene } = makeViewer();
  installRenderGovernor(viewer);
  holdContinuousRender('flights');
  holdContinuousRender('satellites');
  releaseContinuousRender('flights');
  assert.equal(scene.requestRenderMode, false);
  assert.deepEqual(getRenderGovernorDiagnostics().holds, ['satellites']);
  releaseContinuousRender('satellites');
  assert.equal(scene.requestRenderMode, true);
});

test('governorRequestRender forwards to the scene and records reasons only in idle mode', () => {
  const { viewer, calls } = makeViewer();
  installRenderGovernor(viewer);
  const baseline = calls.requestRender;
  governorRequestRender('layer-tick:earthquakes');
  assert.equal(calls.requestRender, baseline + 1);
  assert.equal(getRenderGovernorDiagnostics().recentRequests.at(-1).reason, 'layer-tick:earthquakes');
  holdContinuousRender('flights');
  const idleRequests = getRenderGovernorDiagnostics().recentRequests.length;
  governorRequestRender('slider');
  assert.equal(
    getRenderGovernorDiagnostics().recentRequests.length,
    idleRequests,
    'continuous-mode requests are not recorded as idle diagnostics',
  );
});

test('hold/release/request are safe no-ops before install (test environments without a viewer)', () => {
  holdContinuousRender('flights');
  releaseContinuousRender('flights');
  governorRequestRender('noop');
  assert.equal(getRenderGovernorDiagnostics().installed, false);
});

test('holds registered before install apply at install time', () => {
  holdContinuousRender('flights');
  const { viewer, scene } = makeViewer();
  installRenderGovernor(viewer);
  assert.equal(scene.requestRenderMode, false, 'pre-install hold keeps continuous mode');
  releaseContinuousRender('flights');
  assert.equal(scene.requestRenderMode, true);
});

/** Which of `ticks` ticks, `dt` seconds apart from `from` ms, are `owner`'s update frames. */
function updateFramesOf(preUpdate, owner, ticks, dt, from = 0) {
  const seen = [];
  for (let i = 0; i < ticks; i++) {
    preUpdate.raiseEvent({ now: from + i * dt * 1000, dt });
    seen.push(isUpdateFrame(owner));
  }
  return seen;
}

test('no hold lowers the frame rate: held or not, the loop draws at the cap', () => {
  for (const cap of [60, 144, 0]) {
    _resetRenderGovernorForTest();
    setFrameRateCap(cap);
    const expected = cap > 0 ? cap : undefined;
    const { viewer } = makeViewer();
    installRenderGovernor(viewer);
    assert.equal(viewer.targetFrameRate, expected, `idle at ${cap}`);
    holdContinuousRender('satellites', { updateFps: 15 });
    assert.equal(viewer.targetFrameRate, expected, 'a layer updating at 15');
    holdContinuousRender('flights', { updateFps: 30 });
    assert.equal(viewer.targetFrameRate, expected, 'and one at 30');
    holdContinuousRender('flights', { updateFps: 20 });
    assert.equal(viewer.targetFrameRate, expected, 'a holder lowering its rate');
    holdContinuousRender('traffic');
    assert.equal(viewer.targetFrameRate, expected, 'holds without a rate');
    releaseContinuousRender('traffic');
    releaseContinuousRender('flights');
    releaseContinuousRender('satellites');
    assert.equal(viewer.targetFrameRate, expected, 'idle again');
  }
});

test('each rated owner updates at its own rate, whatever else holds, the map every frame', () => {
  const { viewer, preUpdate } = makeViewer();
  installRenderGovernor(viewer);
  holdContinuousRender('satellites', { updateFps: 15 });
  holdContinuousRender('flights', { updateFps: 30 });
  assert.equal(viewer.targetFrameRate, DEFAULT_FRAME_RATE);
  const flights = [];
  const satellites = [];
  for (let i = 0; i < 8; i++) {
    preUpdate.raiseEvent({ now: (i * 1000) / 60, dt: 1 / 60 });
    flights.push(isUpdateFrame('flights'));
    satellites.push(isUpdateFrame('satellites'));
  }
  // At 60 frames a second, 30 updates is every other frame and 15 every
  // fourth: one owner's rate never lifts another's.
  assert.deepEqual(flights, [true, false, true, false, true, false, true, false]);
  assert.deepEqual(satellites, [true, false, false, false, true, false, false, false]);
  // A layer holding with no rate (a moving transit fleet) changes neither.
  holdContinuousRender('transit');
  const before = updateFramesOf(preUpdate, 'satellites', 4, 1 / 60, 1000);
  assert.equal(before.filter(Boolean).length, 1);
  assert.equal(isUpdateFrame('transit'), true, 'its own: every frame');
  releaseContinuousRender('transit');
  // At 120, 20 a second is every sixth frame.
  holdContinuousRender('flights', { updateFps: 20 });
  assert.deepEqual(
    updateFramesOf(preUpdate, 'flights', 9, 1 / 120, 2000),
    [true, false, false, false, false, false, true, false, false],
  );
  // At 144, 30 a second: one in about five, never two in a row.
  holdContinuousRender('flights', { updateFps: 30 });
  const at144 = updateFramesOf(preUpdate, 'flights', 144, 1 / 144, 3000);
  assert.equal(at144.filter(Boolean).length, 30);
  assert.ok(!at144.some((shown, i) => shown && at144[i + 1]));
});

test('Cesium preUpdate callbacks derive dt from the page clock without allocating', () => {
  let page = 0;
  const { viewer, scene, preUpdate } = makeViewer();
  installRenderGovernor(viewer, { pageClock: () => page });
  holdContinuousRender('flights', { updateFps: 30 });
  const seen = [];
  for (let i = 0; i < 6; i++) {
    page = (i * 1000) / 60;
    preUpdate.raiseEvent(scene);
    seen.push(isUpdateFrame('flights'));
  }
  assert.deepEqual(seen, [true, false, true, false, true, false]);
});

test('every frame is an update frame while the camera moves, a target is followed or the clock plays', () => {
  const { viewer, preUpdate } = makeViewer();
  installRenderGovernor(viewer);
  assert.equal(isUpdateFrame('flights'), true, 'no hold: every frame');
  holdContinuousRender('flights', { updateFps: 30 });
  preUpdate.raiseEvent({ now: 0, dt: 1 / 60 });
  preUpdate.raiseEvent({ now: 16, dt: 1 / 60 });
  assert.equal(isUpdateFrame('flights'), false);
  for (const owner of ['camera', 'tracked-entity', 'world-time']) {
    holdContinuousRender(owner);
    assert.equal(isUpdateFrame('flights'), true, `${owner}: from the hold on`);
    assert.ok(
      Number.isFinite(updateFrameTime('flights')),
      'its own time still, so it never steps back',
    );
    releaseContinuousRender(owner);
    assert.equal(isUpdateFrame('flights'), false, `${owner} let go`);
  }
  releaseContinuousRender('flights');
  assert.equal(isUpdateFrame('flights'), true, 'no rate: every frame');
});

test('an owner taking a rate another owner has updates at once, on a beat of its own', () => {
  const { viewer, preUpdate } = makeViewer();
  installRenderGovernor(viewer);
  holdContinuousRender('traffic', { updateFps: 15 });
  preUpdate.raiseEvent({ now: 0, dt: 1 / 60 });
  preUpdate.raiseEvent({ now: 16.7, dt: 1 / 60 });
  holdContinuousRender('flights', { updateFps: 15 });
  assert.equal(isUpdateFrame('flights'), true, 'its first frame is one');
  preUpdate.raiseEvent({ now: 33.3, dt: 1 / 60 });
  assert.equal(isUpdateFrame('flights'), true, 'and its beat starts there');
  assert.equal(isUpdateFrame('traffic'), false, "traffic's is its own");
});

test('after the camera stops, an owner resumes from the last frame it moved, never earlier', () => {
  let wall = 1_000;
  const { viewer, preUpdate } = makeViewer();
  installRenderGovernor(viewer, { wallClock: () => wall });
  holdContinuousRender('satellites', { updateFps: 15 });
  preUpdate.raiseEvent({ now: 0, dt: 1 / 60 });
  holdContinuousRender('camera');
  wall = 1_017;
  preUpdate.raiseEvent({ now: 16.7, dt: 1 / 60 });
  wall = 1_033;
  preUpdate.raiseEvent({ now: 33.3, dt: 1 / 60 });
  releaseContinuousRender('camera');
  wall = 1_050;
  preUpdate.raiseEvent({ now: 50, dt: 1 / 60 });
  assert.equal(isUpdateFrame('satellites'), false);
  assert.equal(updateFrameTime('satellites'), 1_033, 'the last moving frame');
  wall = 1_100;
  preUpdate.raiseEvent({ now: 100, dt: 1 / 60 });
  assert.equal(isUpdateFrame('satellites'), true, 'a period after it');
});

test('a hold with a rate taken part way through a tick reads the time now', () => {
  let wall = 1_000;
  let page = 10;
  const { viewer, preUpdate } = makeViewer();
  installRenderGovernor(viewer, {
    wallClock: () => wall,
    pageClock: () => page,
  });
  preUpdate.raiseEvent({ now: 0, dt: 1 / 60 });
  wall = 5_000;
  page = 4_010;
  holdContinuousRender('flights', { updateFps: 30 });
  assert.equal(isUpdateFrame('flights'), true);
  assert.equal(updateFrameTime('flights'), 5_000);
  assert.equal(updateFrameNow('flights'), 4_010);
});

test("an owner's update frame time is the wall time of its last update frame, while it has a rate", () => {
  let wall = 1_000;
  const { viewer, preUpdate } = makeViewer();
  installRenderGovernor(viewer, { wallClock: () => wall });
  holdContinuousRender('flights', { updateFps: 30 });
  preUpdate.raiseEvent({ now: 0, dt: 1 / 60 });
  assert.equal(updateFrameTime('flights'), 1_000);
  wall = 1_016;
  preUpdate.raiseEvent({ now: 16, dt: 1 / 60 });
  assert.equal(updateFrameTime('flights'), 1_000, 'held still between them');
  wall = 1_033;
  preUpdate.raiseEvent({ now: 33, dt: 1 / 60 });
  assert.equal(updateFrameTime('flights'), 1_033);
  assert.ok(Number.isNaN(updateFrameTime('transit')), 'an owner with no rate');
  releaseContinuousRender('flights');
  assert.ok(Number.isNaN(updateFrameTime('flights')), "the renderer's own time");
});

test("the user's frame rate is the rate, idle or held, 60 until set", () => {
  const { viewer } = makeViewer();
  installRenderGovernor(viewer);
  assert.equal(frameRateCap(), DEFAULT_FRAME_RATE);
  assert.equal(viewer.targetFrameRate, 60, 'idle');
  holdContinuousRender('camera');
  assert.equal(viewer.targetFrameRate, 60, 'a hold asking no rate');
  holdContinuousRender('satellites', { updateFps: 15 });
  assert.equal(viewer.targetFrameRate, 60);
  releaseContinuousRender('camera');
  assert.equal(viewer.targetFrameRate, 60, 'a layer updating at 15 leaves it');
  setFrameRateCap(10);
  assert.equal(viewer.targetFrameRate, 10);
  setFrameRateCap(144);
  assert.equal(viewer.targetFrameRate, 144);
  releaseContinuousRender('satellites');
  assert.equal(viewer.targetFrameRate, 144, 'idle at the cap');
  setFrameRateCap(0);
  assert.equal(viewer.targetFrameRate, undefined, 'unlimited');
});

test('camera moveStart/moveEnd and drift sampling manage the camera hold and clean up on uninstall', () => {
  const timers = new Map();
  let nextId = 1;
  const { viewer, camera, scene } = makeViewer({ withCamera: true });
  installRenderGovernor(viewer, {
    setTimeout(fn) {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });
  camera.moveStart.raiseEvent();
  assert.equal(scene.requestRenderMode, false);
  assert.ok(getRenderGovernorDiagnostics().holds.includes('camera'));
  assert.equal(isHeldByOther('flights'), true);
  assert.equal(isHeldByOther('camera'), false);
  // Two resting samples release a drifting camera without moveEnd.
  const [first] = [...timers.entries()];
  timers.delete(first[0]);
  first[1]();
  assert.ok(getRenderGovernorDiagnostics().holds.includes('camera'));
  const [second] = [...timers.entries()];
  timers.delete(second[0]);
  second[1]();
  assert.equal(getRenderGovernorDiagnostics().holds.includes('camera'), false);
  camera.moveEnd.raiseEvent();
  assert.equal(timers.size, 0);
  uninstallRenderGovernor(viewer);
  assert.equal(camera.moveStart.size, 0);
  assert.equal(camera.moveEnd.size, 0);
});
