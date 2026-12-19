import * as Cesium from 'cesium';
import { msg, t } from '../../i18n/index.js';
import { NO_IMAGERY_HOST, resolveImageryHost } from '../../maps/imageryHost.js';
import {
  LAND_CHANGE_BANDS,
  LAND_CHANGE_CAVEAT,
  LAND_CHANGE_DESCRIPTION,
  LAND_CHARACTER_CLASSES,
  LAND_CHARACTER_DESCRIPTION,
  LANDWATCH_COVERAGE_NOTE,
} from './model.js';

export * from './model.js';
export { createLandCharacterSource, createLandChangeSource } from './source.js';

/**
 * One static LandWatch overlay draped on the globe or the photoreal
 * tileset (whichever the map stack shows), following the radar-flood
 * layer's SingleTileImageryProvider + Rectangle pattern. The image is a
 * committed build product, so `update()` only (re)attaches it.
 */
function createLandWatchLayer({ source, host = resolveImageryHost, def }) {
  if (typeof source?.getSnapshot !== 'function')
    throw new TypeError('LandWatch requires a snapshot source');
  let _viewer = null;
  let _tileset = null;
  let _enabled = false;
  let _snapshot = null;
  let _imagery = null;
  let _collection = null;
  let _lastUpdate = null;
  let _lastError = null;
  let _noImageryHost = false;
  let rowControlsListener = null;
  const notify = () => rowControlsListener?.();

  function detach() {
    if (_imagery && _collection && !_collection.isDestroyed?.())
      _collection.remove(_imagery, true);
    _imagery = null;
    _collection = null;
    _noImageryHost = false;
  }

  function attach() {
    detach();
    if (!_enabled || !_viewer || !_snapshot?.imageUrl) return;
    const target = host({ viewer: _viewer, tileset: _tileset }) || {};
    if (!target.collection) {
      _noImageryHost = true;
      return;
    }
    const [w, s, e, n] = _snapshot.rectangle;
    const provider = new Cesium.SingleTileImageryProvider({
      url: _snapshot.imageUrl,
      rectangle: Cesium.Rectangle.fromDegrees(w, s, e, n),
      tileWidth: 2168,
      tileHeight: 2778,
      credit: 'Google AlphaEarth',
    });
    _collection = target.collection;
    _imagery = _collection.addImageryProvider(provider);
    _imagery.alpha = def.alpha;
    _collection.raiseToTop?.(_imagery);
    _viewer.scene?.requestRender?.();
  }

  const layer = {
    id: def.id,
    name: def.name,
    icon: def.icon,
    source: 'Google AlphaEarth',
    updateInterval: 0,

    init(viewer) {
      _viewer = viewer;
    },

    /** The photoreal tileset, for draping while the globe is hidden. */
    attachTileset(tileset) {
      _tileset = tileset || null;
      if (_enabled) {
        attach();
        notify();
      }
    },

    enable() {
      _enabled = true;
      if (_snapshot) attach();
      else void layer.update();
      notify();
    },

    disable() {
      _enabled = false;
      detach();
      notify();
    },

    async update() {
      if (!_enabled) return false;
      try {
        _snapshot = await source.getSnapshot();
        _lastUpdate = Date.now();
        _lastError = null;
        attach();
        notify();
        return true;
      } catch (error) {
        _noImageryHost = false;
        _lastError = error?.message || msg('LandWatch overlay unavailable');
        notify();
        return false;
      }
    },

    destroy() {
      _enabled = false;
      detach();
      _viewer = null;
      _tileset = null;
      _snapshot = null;
      rowControlsListener = null;
    },

    getRowControls() {
      return {
        readout: true,
        summary: {
          label: t('Google AlphaEarth'),
          coverage: t(LANDWATCH_COVERAGE_NOTE),
          detail: def.description,
          lines: [
            { id: 'description', text: t(def.description), muted: true },
            ...(def.note
              ? [{ id: 'caveat', text: t(def.note), muted: true }]
              : []),
          ],
          status: _lastError
            ? _lastError
            : _noImageryHost
              ? t(NO_IMAGERY_HOST)
              : _snapshot
                ? t('Static overlay · 2025 embeddings')
                : t('No overlay loaded'),
        },
        legend: def.legend.map((band) => ({
          color: band.color,
          label: t(band.label),
        })),
        legendCategorical: true,
      };
    },

    setRowControlsListener(listener) {
      rowControlsListener = typeof listener === 'function' ? listener : null;
    },

    getAnalystRecords() {
      if (!_enabled || !_snapshot) return [];
      return [{ id: def.id, rectangle: [..._snapshot.rectangle] }];
    },

    getStats() {
      const noHost = _enabled && _noImageryHost && !_lastError;
      return {
        count: _snapshot && _enabled ? 1 : 0,
        lastUpdate: _lastUpdate,
        error: _lastError,
        ...(noHost ? { status: 'idle', statusMessage: NO_IMAGERY_HOST } : {}),
      };
    },
  };
  return layer;
}

export function createLandCharacterLayer(options = {}) {
  return createLandWatchLayer({
    ...options,
    def: {
      id: 'land-character',
      name: 'Land Character 2025',
      icon: '🗺',
      alpha: 0.9,
      description: LAND_CHARACTER_DESCRIPTION,
      legend: LAND_CHARACTER_CLASSES,
      note: null,
    },
  });
}

export function createLandChangeLayer(options = {}) {
  return createLandWatchLayer({
    ...options,
    def: {
      id: 'land-change',
      name: 'Land Change 2017–2025',
      icon: '🗺',
      alpha: 1,
      description: LAND_CHANGE_DESCRIPTION,
      legend: LAND_CHANGE_BANDS,
      note: LAND_CHANGE_CAVEAT,
    },
  });
}
