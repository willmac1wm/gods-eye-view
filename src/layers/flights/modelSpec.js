import {
  CLASS_MODEL_REAL,
  CLASS_MODEL_URL,
  CLASS_SCALE_3D,
} from '../../data/aircraftClass.js';
import {
  trailAnchorForModel,
  visualCenterForModel,
} from '../../data/modelVisualAnchor.js';
import {
  MODEL_BELLY_OFFSET_NATIVE,
  MODEL_COLOR_BLEND_AMOUNT,
  MODEL_NATIVE_RADIUS_M,
  MODEL_SCALE,
  PLANE_MODEL_URL,
} from './policy.js';

/** @type {Map<string, {spec: object|undefined, key: string|undefined, classKey: string}>} */
const civilSpecCache = new Map();

/** @type {Map<string, Map<number|string, string>>} url -> scale -> `${url}@${scale}` */
const specKeyCache = new Map();

/** A cache key part: a string as it is (no new one), nullish as '', anything else as its text. */
const keyText = (value) =>
  typeof value === 'string' ? value : value == null ? '' : String(value);

/**
 * `cache`'s entry for `klass`, made when it has none: its `spec` and
 * precomputed `key` are read, and written once worked out, without allocating
 * a new key on every ask. `cache` is a Map kept for this (`new Map()`).
 * @param {Map} cache
 * @param {unknown} klass Aircraft class from `classifyAircraft`.
 * @returns {{spec: object|undefined, key: string|undefined, classKey: string}}
 */
export function aircraftSpecCacheEntry(cache, klass) {
  const classKey = keyText(klass);
  let entry = cache.get(classKey);
  if (entry === undefined) {
    entry = { spec: undefined, key: undefined, classKey };
    cache.set(classKey, entry);
  }
  return entry;
}

/**
 * Cached identity key (`${spec.url}@${spec.scale}`) for a loaded model spec,
 * read through nested maps (`url`, then `scale`) instead of building a fresh
 * template string on every ask.
 * @param {{url?: unknown, scale?: unknown}|null|undefined} spec
 * @returns {string}
 */
export function modelSpecKey(spec) {
  const urlKey = keyText(spec?.url);
  let byScale = specKeyCache.get(urlKey);
  if (byScale === undefined) {
    byScale = new Map();
    specKeyCache.set(urlKey, byScale);
  }
  const scale = spec?.scale;
  const scaleKey =
    typeof scale === 'number' || typeof scale === 'string'
      ? scale
      : keyText(scale);
  let key = byScale.get(scaleKey);
  if (key === undefined) {
    key = `${urlKey}@${scaleKey}`;
    byScale.set(scaleKey, key);
  }
  return key;
}

/**
 * The glTF asset, scale and measured geometry a civil aircraft class renders
 * with. Real per-class GLBs are baked to real-world meters (scale 1, measured
 * belly and radius); classes without one share airplane.glb at the class's
 * 3D scale. Shared by the Flights layer and the Local ADS-B layer so both draw
 * the same model for the same class. Cached per class so repeated asks
 * allocate nothing.
 * @param {string} klass Aircraft class from `classifyAircraft`.
 * @returns {{url:string, scale:number, nativeRadiusM:number, bellyM:number,
 *   blendAmount:number, visualCenterNative:object, trailAnchorNative:object}}
 */
export function civilAircraftModelSpec(klass) {
  const entry = aircraftSpecCacheEntry(civilSpecCache, klass);
  if (entry.spec) return entry.spec;
  const classKey = entry.classKey;
  const real = Object.hasOwn(CLASS_MODEL_REAL, classKey)
    ? CLASS_MODEL_REAL[classKey]
    : undefined;
  let spec;
  if (real) {
    spec = Object.freeze({
      url: real.url,
      scale: 1,
      nativeRadiusM: real.radiusM,
      bellyM: real.bellyM,
      blendAmount: MODEL_COLOR_BLEND_AMOUNT,
      visualCenterNative: visualCenterForModel(real.url),
      trailAnchorNative: trailAnchorForModel(real.url),
    });
  } else {
    const scale =
      MODEL_SCALE *
      ((Object.hasOwn(CLASS_SCALE_3D, classKey) && CLASS_SCALE_3D[classKey]) ||
        1);
    const url =
      (Object.hasOwn(CLASS_MODEL_URL, classKey) && CLASS_MODEL_URL[classKey]) ||
      PLANE_MODEL_URL;
    spec = Object.freeze({
      url,
      scale,
      nativeRadiusM: MODEL_NATIVE_RADIUS_M,
      bellyM: MODEL_BELLY_OFFSET_NATIVE * scale,
      blendAmount: MODEL_COLOR_BLEND_AMOUNT,
      visualCenterNative: visualCenterForModel(url),
      trailAnchorNative: trailAnchorForModel(url),
    });
  }
  entry.spec = spec;
  entry.key = modelSpecKey(spec);
  return spec;
}
