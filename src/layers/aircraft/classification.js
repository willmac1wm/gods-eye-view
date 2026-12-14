import {
  DEFAULT_MIL_GOV_CATEGORY_MASK,
  decodeMilGovCategoryMask,
  normalizeMilGovCategoryMask,
} from '../../data/aircraftCategoryMask.js';

/** Instance-owned military identity and active-layer classification.
 * Both aircraft layers share the same application-supplied registry. */
export function createMilitaryRegistry({ source, now = Date.now } = {}) {
  const MIL_POLL_INTERVAL_MS = 60000;

  /** @type {Set<string>} Lowercase ICAO24 hexes known to be military. */
  const _milIcaos = new Set();
  /**
   * Military/government categories currently TRACKED (boxed by the
   * detection overlay), as a canonical mask + set. Default is every
   * category tracked, in lockstep with the `milGovCategories` default in
   * layerState.js: a fresh boot never runs layer-state restoration, so
   * this initializer is what the app actually starts with.
   * @type {string}
   */
  let _trackedCategoryMask = DEFAULT_MIL_GOV_CATEGORY_MASK;
  /** @type {Set<string>} Category ids in the current mask. */
  let _trackedCategories = new Set(
    Object.entries(decodeMilGovCategoryMask(_trackedCategoryMask))
      .filter(([, tracked]) => tracked)
      .map(([id]) => id),
  );
  /** @type {boolean} True while the dedicated military layer is enabled. */
  let _militaryLayerActive = false;
  /** @type {Set<(active: boolean) => void>} Fired on active-state TRANSITIONS. */
  const _activeChangeListeners = new Set();
  /** @type {number} Epoch ms of the last registry refresh (any source). */
  let _lastRefreshMs = 0;
  /** @type {boolean} A self-poll fetch is in flight. */
  let _polling = false;
  let currentSource = null;
  let lifetime = null;
  let releaseSource = null;

  /** Replace the classification source and cancel its outstanding work. */
  function configureSource(nextSource, { signal } = {}) {
    if (typeof nextSource?.getSnapshot !== 'function')
      throw new TypeError('A snapshot source is required');
    releaseSource?.();
    const controller = new AbortController();
    lifetime = controller;
    currentSource = nextSource;
    _milIcaos.clear();
    _lastRefreshMs = 0;
    _polling = false;
    const release = () => {
      controller.abort();
      signal?.removeEventListener('abort', release);
      if (lifetime !== controller) return;
      currentSource = null;
      lifetime = null;
      releaseSource = null;
      _milIcaos.clear();
      _lastRefreshMs = 0;
      _polling = false;
    };
    releaseSource = release;
    if (signal?.aborted) release();
    else signal?.addEventListener('abort', release, { once: true });
    return release;
  }

  /**
   * True when the dedicated military layer currently renders these aircraft
   * (the flights layer should suppress duplicates rather than restyle them).
   * @returns {boolean}
   */
  function isMilitaryLayerActive() {
    return _militaryLayerActive;
  }

  /**
   * Marks the dedicated military layer enabled/disabled. On a TRANSITION
   * (value actually changed) the registered change listeners fire so the
   * flights layer can reconcile its duplicates immediately instead of waiting
   * out its 30 s poll (pre-ship audit M2).
   * @param {boolean} active - Whether the military layer renders.
   * @returns {void}
   */
  function setMilitaryLayerActive(active) {
    const next = !!active;
    if (next === _militaryLayerActive) return;
    _militaryLayerActive = next;
    for (const listener of _activeChangeListeners) {
      try {
        listener(next);
      } catch {
        // a broken listener must never break the layer toggle
      }
    }
  }

  /**
   * Subscribes to military-layer active-state transitions (fired only when the
   * value changes, AFTER the new state is committed).
   * @param {(active: boolean) => void} listener - Change callback.
   * @returns {() => void} Unsubscribe function.
   */
  function onMilitaryLayerActiveChange(listener) {
    if (typeof listener !== 'function') return () => {};
    _activeChangeListeners.add(listener);
    return () => _activeChangeListeners.delete(listener);
  }

  /**
   * Replaces/extends the known-military set from a fresh poll.
   * Adds only — transient dropouts from one poll must not declassify an
   * aircraft mid-session (the set stays small: a few hundred hexes).
   * @param {Iterable<string>} icaos - ICAO24 hexes from a /v2/mil response.
   * @returns {void}
   */
  function registerMilitaryIcaos(icaos) {
    for (const icao of icaos || []) {
      const hex = String(icao || '')
        .trim()
        .toLowerCase();
      if (hex) _milIcaos.add(hex);
    }
    _lastRefreshMs = now();
  }

  /**
   * Whether an aircraft is known military.
   * @param {string} icao24 - ICAO24 hex (any case).
   * @returns {boolean}
   */
  function isMilitaryIcao(icao24) {
    return _milIcaos.has(String(icao24 || '').toLowerCase());
  }

  /**
   * Replace the tracked-category choice. Accepts the canonical mask
   * string, or a (partial) object of booleans as the layers' params carry
   * it — a category the object leaves out keeps its default, which is
   * tracked. Invalid values are rejected whole, never salvaged.
   * @param {string|Record<string, boolean>} value - The new choice.
   * @returns {boolean} True when the choice was applied.
   */
  function setTrackedCategories(value) {
    const mask = normalizeMilGovCategoryMask(value);
    if (mask === null) return false;
    if (mask === _trackedCategoryMask) return true;
    _trackedCategoryMask = mask;
    _trackedCategories = new Set(
      Object.entries(decodeMilGovCategoryMask(mask))
        .filter(([, tracked]) => tracked)
        .map(([id]) => id),
    );
    return true;
  }

  /**
   * Whether a tracking category is currently tracked.
   * @param {string} categoryId - One of MIL_GOV_CATEGORY_IDS.
   * @returns {boolean}
   */
  function isCategoryTracked(categoryId) {
    return _trackedCategories.has(categoryId);
  }

  /**
   * The tracked-category choice as an object of booleans (the layers'
   * `milGovCategories` param form).
   * @returns {Record<string, boolean>}
   */
  function trackedCategories() {
    return decodeMilGovCategoryMask(_trackedCategoryMask);
  }

  /**
   * The tracked-category choice as its canonical mask string (the
   * layer-state codec's form).
   * @returns {string}
   */
  function trackedCategoryMask() {
    return _trackedCategoryMask;
  }

  /** Refresh known identities while the dedicated layer is disabled.
   * A failed or cancelled request retains the current set and never swaps sources. */
  async function refreshMilitaryRegistryIfStale() {
    if (
      !currentSource ||
      !lifetime ||
      lifetime.signal.aborted ||
      _militaryLayerActive
    )
      return;
    if (_polling || now() - _lastRefreshMs < MIL_POLL_INTERVAL_MS) return;
    const owner = lifetime;
    const requestSource = currentSource;
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(10000)]);
    _polling = true;
    try {
      const ids =
        typeof requestSource.getIdentities === 'function'
          ? await requestSource.getIdentities({}, { signal })
          : (await requestSource.getSnapshot({}, { signal })).records.map(
              (record) => record.id,
            );
      signal.throwIfAborted();
      if (lifetime !== owner) return;
      if (!Array.isArray(ids))
        throw new TypeError('Expected aircraft identities');
      registerMilitaryIcaos(ids);
    } catch {
      // Keep the existing classification through source outages.
    } finally {
      if (lifetime === owner) _polling = false;
    }
  }
  function dispose() {
    releaseSource?.();
    _milIcaos.clear();
    _lastRefreshMs = 0;
    _activeChangeListeners.clear();
    _militaryLayerActive = false;
    _trackedCategoryMask = DEFAULT_MIL_GOV_CATEGORY_MASK;
    _trackedCategories = new Set(
      Object.entries(decodeMilGovCategoryMask(_trackedCategoryMask))
        .filter(([, tracked]) => tracked)
        .map(([id]) => id),
    );
  }
  if (source) configureSource(source);
  return {
    configureSource,
    dispose,
    isMilitaryLayerActive,
    setMilitaryLayerActive,
    onMilitaryLayerActiveChange,
    registerMilitaryIcaos,
    isMilitaryIcao,
    setTrackedCategories,
    isCategoryTracked,
    trackedCategories,
    trackedCategoryMask,
    refreshMilitaryRegistryIfStale,
  };
}
