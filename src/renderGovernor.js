/**
 * Idle render governor.
 *
 * The problem: Cesium's default render loop repaints every vsync forever, so
 * the app burned ~60% GPU + ~54% of a core with ZERO layers enabled and a
 * parked camera. The fix: flip the scene into Cesium's `requestRenderMode`
 * whenever nothing animates per frame, and return to the continuous loop the
 * moment something does.
 *
 * Architecture — a binary mode driven by ref-counted holds:
 *
 * - **Continuous mode** (`requestRenderMode = false`) while ANY hold is
 *   registered. Every per-frame animator — fleet interpolation, traffic sim,
 *   satellite motion, tracked-entity follow, style crossfades, CCTV
 *   projection — registers a hold for exactly the lifetime of its scene-loop
 *   listener or animation.
 * - **Idle mode** (`requestRenderMode = true`) when zero holds. Cesium
 *   auto-renders on camera input and tile loads; every other scene mutation
 *   must call `governorRequestRender()` for its one frame. Discrete mutators
 *   (layer poll ticks, slider writes, annotation changes) route through that.
 *
 * Holds are identity-keyed (a Set of owner ids), NOT a counter — a module
 * that double-holds or double-releases cannot corrupt the mode. Owners are
 * short stable strings ('flights', 'traffic', 'style-anim', …) so the
 * diagnostics read like a story.
 *
 * Frame rate: the loop draws at the Display frame rate cap (`setFrameRateCap`,
 * DEFAULT_FRAME_RATE until then; 0, unlimited, leaves the display's), held or
 * not. No hold lowers it: a moving layer that needs fewer updates than that
 * skips its own work on the frames between, while the map draws every frame.
 *
 * Update frames: a hold may say how often its owner's own work needs to run
 * (`holdContinuousRender(owner, { updateFps })`); moving layers may hold
 * through their pace (`src/renderPace.js`) at 15, 20, 30 or 60, or with none
 * (every frame) when their fastest mark needs more. Each owner with a rate has
 * its own update frames at that rate (`isUpdateFrame(owner)`), on an even beat
 * at any display rate, and does its own work on them only: another owner's
 * hold, rated or not, never changes them. While the camera moves, a followed
 * target is tracked or the world clock plays (`SCENE_MOVING_HOLDS`), every
 * frame is an update frame for every owner, as what each draws moves on screen
 * then. Camera movement takes a 'camera' hold from `moveStart` to `moveEnd`.
 *
 * The governor's per-frame work is one comparison a tick for each owner that
 * asked for a rate; it allocates nothing.
 */

/** The most frames a second drawn until the user sets their own. */
export const DEFAULT_FRAME_RATE = 60;
/** The most frames a second drawn, whatever moves; 0: the display's rate. */
let _frameRateCap = DEFAULT_FRAME_RATE;

let _viewer = null;
let _installed = false;
const _holds = new Set();

/** Removes the camera move listeners added at install. */
let _removeCameraListeners = null;
/** Stops hearing the installed scene's `preUpdate` ticks. */
let _offTick = null;

/**
 * Each owner that asked for a rate, with its update frames: the rate, whether
 * the frame under way is one (`update`), when the next is due on the loop's
 * clock (`next`), and the wall and page times of the last (`wallMs`,
 * `pageMs`). Each owner keeps its own, so none joins another's beat part way.
 */
const _paceOf = new Map();

/**
 * Holds that move the camera or the scene's time on every frame: while one
 * is out every frame is an update frame for every owner, as what each draws
 * moves on screen every frame.
 */
const SCENE_MOVING_HOLDS = ['camera', 'tracked-entity', 'world-time'];
/** Whether a scene-moving hold is out (SCENE_MOVING_HOLDS). */
let _sceneMoving = false;
/** Reads wall time (epoch ms); injectable at install for tests. */
let _wallClock = () => Date.now();
/** Reads the page's clock (`performance.now()` ms); injectable for tests. */
let _pageClock = () => globalThis.performance?.now() ?? Date.now();
/** Last tick's page time (ms), used to derive `dt` on Cesium `preUpdate`. */
let _lastTickPageMs = -Infinity;

/** Debug trail of the most recent one-shot render requests (idle mode only). */
const _recentRequests = [];
const RECENT_REQUEST_CAP = 16;

function syncSceneMoving() {
  _sceneMoving = false;
  for (let i = 0; i < SCENE_MOVING_HOLDS.length; i++)
    if (_holds.has(SCENE_MOVING_HOLDS[i])) _sceneMoving = true;
}

/** Note `ownerId`'s update rate (0: none); a new rate updates at once. */
function setUpdateRate(ownerId, rate) {
  const pace = _paceOf.get(ownerId);
  if (!(rate > 0)) {
    _paceOf.delete(ownerId);
    return;
  }
  if (pace?.rate === rate) return;
  _paceOf.set(ownerId, {
    rate,
    update: true,
    next: -Infinity,
    wallMs: _wallClock(),
    pageMs: _pageClock(),
  });
}

function applyMode() {
  if (!_installed || !_viewer?.scene) return;
  const continuous = _holds.size > 0;
  const scene = _viewer.scene;
  if (scene.requestRenderMode === !continuous) return;
  scene.requestRenderMode = !continuous;
  if (!continuous) {
    // Entering idle: render one settling frame so anything the last
    // continuous frame mutated is on screen before the loop stops.
    scene.requestRender?.();
  }
}

/** Draw at the user's cap, held or not. */
function applyRate() {
  if (!_installed || !_viewer) return;
  _viewer.targetFrameRate = _frameRateCap > 0 ? _frameRateCap : undefined;
}

// The tick under way, read by tickPace (kept here so a tick allocates nothing).
let _tickNow = 0;
let _tickSlack = 0;
let _tickWallMs = 0;
let _tickPageMs = 0;

/**
 * An owner's tick: at its rate, the tick nearest each update frame's due
 * time (within half a tick) is one, and the next is due a period after this
 * one was, so they keep an even beat at any display rate. While the scene
 * moves every tick is one, and its beat starts again from the last.
 */
function tickPace(pace) {
  const period = 1000 / pace.rate;
  if (_sceneMoving) {
    pace.update = true;
    pace.wallMs = _tickWallMs;
    pace.pageMs = _tickPageMs;
    pace.next = _tickNow + period;
    return;
  }
  if (_tickNow + _tickSlack < pace.next) {
    pace.update = false;
    return;
  }
  pace.update = true;
  pace.wallMs = _tickWallMs;
  pace.pageMs = _tickPageMs;
  pace.next =
    pace.next + period > _tickNow ? pace.next + period : _tickNow + period;
}

/**
 * Each `preUpdate` tick: determine which rated owners have an update frame.
 * Accepts either Cesium's `(scene, julianDate)` callback signature (reading
 * the injected/page clock) or a test tick object `{ now, dt }`.
 * @param {object} [arg]
 */
function onTick(arg) {
  if (arg && typeof arg === 'object' && typeof arg.now === 'number') {
    if (_paceOf.size === 0) return;
    _tickNow = arg.now;
    _tickSlack = arg.dt > 0 ? arg.dt * 500 : 0;
    _tickWallMs = _wallClock();
    _tickPageMs = _pageClock();
    _paceOf.forEach(tickPace);
    return;
  }
  const pageMs = _pageClock();
  if (_paceOf.size === 0) {
    _lastTickPageMs = pageMs;
    return;
  }
  const dt =
    _lastTickPageMs > -Infinity
      ? Math.min(0.25, Math.max(0, (pageMs - _lastTickPageMs) / 1000))
      : 0;
  _lastTickPageMs = pageMs;
  _tickNow = pageMs;
  _tickSlack = dt > 0 ? dt * 500 : 0;
  _tickWallMs = _wallClock();
  _tickPageMs = pageMs;
  _paceOf.forEach(tickPace);
}

/** The update frames `ownerId` keeps, or null: no rate, every frame. */
function beatOf(ownerId) {
  return _installed ? (_paceOf.get(ownerId) ?? null) : null;
}

/**
 * Whether the frame under way is an update frame for `ownerId`: an owner
 * that holds with an `updateFps` runs its own per-frame work on its update
 * frames only, and leaves what it drew as it is on the others. Each owner
 * keeps its own rate: another owner's hold, rated or not, never changes it.
 * True on every frame for an owner with no rate, while the camera moves, a
 * followed target is tracked or the world clock plays (`SCENE_MOVING_HOLDS`),
 * or with no governor installed. Allocates nothing.
 * @param {string} ownerId The owner's hold id ('flights', 'satellites').
 * @returns {boolean}
 */
export function isUpdateFrame(ownerId) {
  const beat = beatOf(ownerId);
  return beat ? _sceneMoving || beat.update : true;
}

/**
 * Wall time (epoch ms) of `ownerId`'s last update frame, for an owner with
 * a rate: the time its live motion is drawn at, so marks moved on the GPU move
 * on its update frames only (while the scene moves, every frame's, so it never
 * steps back when it stops). NaN for an owner with no rate: the renderer draws
 * its marks at its own time. Read on an update frame it is this frame's.
 * @param {string} ownerId
 * @returns {number}
 */
export function updateFrameTime(ownerId) {
  const beat = beatOf(ownerId);
  return beat ? beat.wallMs : Number.NaN;
}

/**
 * The page's clock (`performance.now()` ms) at `ownerId`'s last update
 * frame, while it updates on some frames only: the clock its flowing dashes
 * run on (`flowClock`). NaN otherwise, as `updateFrameTime`.
 * @param {string} ownerId
 * @returns {number}
 */
export function updateFrameNow(ownerId) {
  const beat = beatOf(ownerId);
  return beat ? beat.pageMs : Number.NaN;
}

/**
 * The frames a second the loop draws, held or not: the Display panel's
 * Frame rate. 0 (or less, or not a number) is unlimited: the display's own
 * rate.
 * @param {number} fps
 */
export function setFrameRateCap(fps) {
  const value = Number(fps);
  _frameRateCap = Number.isFinite(value) && value > 0 ? value : 0;
  applyRate();
}

/** The cap `setFrameRateCap` set; 0 is unlimited. */
export function frameRateCap() {
  return _frameRateCap;
}

/** Pose sampling while the camera moves (see watchCameraMotion). */
const CAMERA_SAMPLE_MS = 250;
const CAMERA_POSITION_TOLERANCE_M = 1e-3;
const CAMERA_DIRECTION_TOLERANCE = 1e-9;

function near(a, b, tolerance) {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.z - b.z) <= tolerance
  );
}

/**
 * Hold continuous render while the camera moves. Supports both a Cesium Camera
 * (`moveStart.addEventListener` / `moveEnd.addEventListener`, `positionWC` /
 * `directionWC`) and an evented camera port (`on('moveStart', ...)` /
 * `pose()`). Cesium compares the pose with the last frame's to the last
 * rounding error, and at some poses the camera drifts by a rounding error
 * every frame, so `moveEnd` never comes. From `moveStart` until `moveEnd` the
 * pose is also sampled every 250 ms with a tolerance for that drift: half a
 * second at rest releases the hold and a later move takes it again.
 * @returns {(() => void)|null} Removes the listeners and the sampling.
 */
function watchCameraMotion(camera, { schedule, unschedule }) {
  if (!camera) return null;
  let subscribeStart = null;
  let subscribeEnd = null;
  if (typeof camera.on === 'function') {
    subscribeStart = (cb) => camera.on('moveStart', cb);
    subscribeEnd = (cb) => camera.on('moveEnd', cb);
  } else if (
    typeof camera.moveStart?.addEventListener === 'function' &&
    typeof camera.moveEnd?.addEventListener === 'function'
  ) {
    subscribeStart = (cb) => camera.moveStart.addEventListener(cb);
    subscribeEnd = (cb) => camera.moveEnd.addEventListener(cb);
  } else {
    return null;
  }
  const pose = () => {
    if (typeof camera.pose === 'function') return camera.pose() ?? null;
    const position = camera.positionWC ?? null;
    const direction = camera.directionWC ?? null;
    return position && direction ? { position, direction } : null;
  };
  const last = { position: null, direction: null };
  let timer = null;
  let restingSamples = 0;
  const copy = (v) => (v ? { x: v.x, y: v.y, z: v.z } : null);
  const remember = () => {
    const now = pose();
    last.position = copy(now?.position);
    last.direction = copy(now?.direction);
  };
  const stopSampling = () => {
    if (timer !== null) unschedule(timer);
    timer = null;
  };
  const sample = () => {
    timer = null;
    const now = pose();
    const position = now?.position;
    const direction = now?.direction;
    const atRest =
      !position ||
      !direction ||
      !last.position ||
      (near(position, last.position, CAMERA_POSITION_TOLERANCE_M) &&
        near(direction, last.direction, CAMERA_DIRECTION_TOLERANCE));
    if (atRest) {
      restingSamples += 1;
      if (restingSamples >= 2) releaseContinuousRender('camera');
    } else {
      restingSamples = 0;
      holdContinuousRender('camera');
    }
    remember();
    timer = schedule(sample, CAMERA_SAMPLE_MS);
  };
  const removeStart = subscribeStart(() => {
    holdContinuousRender('camera');
    stopSampling();
    restingSamples = 0;
    remember();
    timer = schedule(sample, CAMERA_SAMPLE_MS);
  });
  const removeEnd = subscribeEnd(() => {
    stopSampling();
    releaseContinuousRender('camera');
  });
  return () => {
    stopSampling();
    removeStart?.();
    removeEnd?.();
  };
}

/**
 * Install the governor on the viewer. Idempotent. Before install,
 * hold/release still record into the holds set (and apply at install time);
 * requests are safe no-ops — so modules can call all three unconditionally
 * in tests without a viewer.
 * @param {Cesium.Viewer} viewer
 * @param {{camera?: object|null, setTimeout?: Function,
 *   clearTimeout?: Function, wallClock?: () => number,
 *   pageClock?: () => number}} [options] Optional camera override and
 *   injectable timers, wall clock and page clock for tests.
 * @returns {void}
 */
export function installRenderGovernor(
  viewer,
  {
    camera = viewer?.camera ?? null,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: unschedule = globalThis.clearTimeout,
    wallClock = () => Date.now(),
    pageClock = () => globalThis.performance?.now() ?? Date.now(),
  } = {},
) {
  if (!viewer?.scene)
    throw new TypeError('installRenderGovernor requires a Cesium viewer');
  _removeCameraListeners?.();
  _removeCameraListeners = null;
  _wallClock = wallClock;
  _pageClock = pageClock;
  releaseContinuousRender('camera');
  if (_viewer !== viewer) {
    _offTick?.();
    _offTick = null;
    _lastTickPageMs = -Infinity;
    _viewer = viewer;
    _installed = true;
    // Never let Cesium re-render on simulation-time deltas behind our back —
    // idle means idle. All re-renders are camera/tiles (Cesium-native) or
    // explicit requests.
    viewer.scene.maximumRenderTimeChange = Infinity;
    _offTick = viewer.scene.preUpdate?.addEventListener?.(onTick) ?? null;
    applyMode();
    applyRate();
  }
  _removeCameraListeners = watchCameraMotion(camera, { schedule, unschedule });
}

/**
 * Register a continuous-render hold. Idempotent per owner.
 * Call where the owner's per-frame work BEGINS (scene listener installed,
 * animation starts, tracking begins). The loop then draws every frame at the
 * Display frame rate cap, whatever `updateFps` says.
 * @param {string} ownerId Short stable id, e.g. 'flights', 'traffic'.
 * @param {{updateFps?: number}} [options] How often the owner's own work
 *   needs to run, for an owner that runs it on update frames only
 *   (`isUpdateFrame`); none: every frame.
 * @returns {void}
 */
export function holdContinuousRender(ownerId, { updateFps = 0 } = {}) {
  if (!ownerId) return;
  setUpdateRate(ownerId, updateFps > 0 ? updateFps : 0);
  _holds.add(ownerId);
  syncSceneMoving();
  applyMode();
  applyRate();
}

/**
 * Release a hold. Safe when never held.
 * Call where the owner's per-frame work ENDS (listener removed, animation
 * settled, tracking stopped, layer disabled).
 * @param {string} ownerId
 * @returns {void}
 */
export function releaseContinuousRender(ownerId) {
  if (!ownerId) return;
  _holds.delete(ownerId);
  setUpdateRate(ownerId, 0);
  syncSceneMoving();
  applyMode();
  applyRate();
}

/**
 * Whether an owner other than `ownerId` holds continuous rendering now.
 * Allocates nothing, for a per-frame check.
 * @param {string} ownerId
 * @returns {boolean}
 */
export function isHeldByOther(ownerId) {
  for (const owner of _holds) if (owner !== ownerId) return true;
  return false;
}

/**
 * One-shot render request for a discrete scene mutation (layer tick, slider
 * write, annotation change). Always forwards to scene.requestRender() — in
 * continuous mode that is a harmless flag set (and forwarding closes the
 * request-then-last-release race); only idle-mode requests are recorded in
 * diagnostics. Cheap enough to call unconditionally after any mutation.
 * @param {string} [reason] For diagnostics only.
 * @returns {void}
 */
export function governorRequestRender(reason = 'unspecified') {
  if (!_installed || !_viewer?.scene) return;
  if (_holds.size === 0) {
    _recentRequests.push({ reason, at: Date.now() });
    if (_recentRequests.length > RECENT_REQUEST_CAP) _recentRequests.shift();
  }
  _viewer.scene.requestRender?.();
}

/**
 * @returns {{installed: boolean, mode: 'continuous'|'idle', holds: string[],
 *   recentRequests: Array<{reason: string, at: number}>}}
 */
export function getRenderGovernorDiagnostics() {
  return {
    installed: _installed,
    mode: _holds.size > 0 ? 'continuous' : 'idle',
    holds: [..._holds].sort(),
    recentRequests: [..._recentRequests],
  };
}

/** Release the installed viewer after its animation owners have stopped. */
export function uninstallRenderGovernor(viewer) {
  if (_viewer !== viewer) return;
  _removeCameraListeners?.();
  _removeCameraListeners = null;
  _offTick?.();
  _offTick = null;
  _viewer = null;
  _installed = false;
  _holds.clear();
  _paceOf.clear();
  _sceneMoving = false;
  _lastTickPageMs = -Infinity;
  _wallClock = () => Date.now();
  _pageClock = () => globalThis.performance?.now() ?? Date.now();
  _recentRequests.length = 0;
}

/** Test seam: reset module state between unit tests. */
export function _resetRenderGovernorForTest() {
  _frameRateCap = DEFAULT_FRAME_RATE;
  _removeCameraListeners?.();
  _removeCameraListeners = null;
  _offTick?.();
  _offTick = null;
  _viewer = null;
  _installed = false;
  _holds.clear();
  _paceOf.clear();
  _sceneMoving = false;
  _lastTickPageMs = -Infinity;
  _wallClock = () => Date.now();
  _pageClock = () => globalThis.performance?.now() ?? Date.now();
  _recentRequests.length = 0;
}
