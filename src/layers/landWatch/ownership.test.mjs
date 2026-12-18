import assert from 'node:assert/strict';
import test from 'node:test';
import { layerFeedState } from '../../data/feedState.js';
import { normalizeLayerLoading } from '../../loadingFeedback.js';
import { NO_IMAGERY_HOST } from '../../maps/imageryHost.js';
import { createLandChangeLayer, createLandCharacterLayer } from './index.js';

const snapshot = {
  imageUrl: 'https://example.test/overlay.png',
  rectangle: [-75.1, 38.9, -74.6, 39.4],
};

function harness(create, { source, host, addImageryProvider } = {}) {
  const removed = [];
  const collection = {
    addImageryProvider:
      addImageryProvider ||
      ((provider) => ({
        provider,
        alpha: 1,
      })),
    remove(imagery, destroy) {
      removed.push([imagery, destroy]);
    },
    raiseToTop() {},
    isDestroyed: () => false,
  };
  const viewer = {
    imageryLayers: collection,
    scene: { globe: { show: true }, requestRender() {} },
  };
  const layer = create({
    source: source || { getSnapshot: async () => snapshot },
    host: host || (() => ({ collection, kind: 'globe' })),
  });
  layer.init(viewer);
  return { layer, collection, removed };
}

test('character layer is off until enabled, then drapes one tile', async () => {
  const { layer, removed } = harness(createLandCharacterLayer);
  assert.equal(layer.id, 'land-character');
  assert.equal(layer.getStats().count, 0);
  layer.enable();
  // Enable kicks off the async update; wait a tick for the attach.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(layer.getStats().count, 1);
  const controls = layer.getRowControls();
  assert.equal(controls.legend.length, 10);
  layer.disable();
  assert.equal(removed.length, 1);
  layer.destroy();
});

test('change layer row controls carry the caveat line', async () => {
  const { layer } = harness(createLandChangeLayer);
  assert.equal(layer.id, 'land-change');
  const controls = layer.getRowControls();
  const caveat = controls.summary.lines.find((line) => line.id === 'caveat');
  assert.match(caveat.text, /model change \(v2\.1\)/);
  assert.equal(controls.legend.length, 3);
  layer.destroy();
});

test('non-hosting map stack reports guidance status, not an error or DEGRADED, for both Land layers', async () => {
  for (const create of [createLandCharacterLayer, createLandChangeLayer]) {
    let currentHost = { collection: null, kind: 'none' };
    const { layer, collection } = harness(create, {
      host: () => currentHost,
    });
    let notifications = 0;
    layer.setRowControlsListener(() => {
      notifications += 1;
    });

    layer.enable();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stats = layer.getStats();
    assert.equal(stats.error, null);
    assert.equal(stats.status, 'idle');
    assert.equal(stats.statusMessage, NO_IMAGERY_HOST);
    assert.equal(layerFeedState(stats), 'nominal');

    const loading = normalizeLayerLoading({
      id: layer.id,
      name: layer.name,
      enabled: true,
      stats,
    });
    assert.equal(loading.error, null);
    assert.equal(loading.degraded, false);
    assert.equal(loading.unavailable, false);
    assert.equal(layer.getRowControls().summary.status, NO_IMAGERY_HOST);

    // Switching to a hosting map stack clears the guidance status and drapes.
    const beforeAttach = notifications;
    currentHost = { collection, kind: 'tileset' };
    layer.attachTileset({ imageryLayers: collection });
    assert.ok(notifications > beforeAttach);
    const hostedStats = layer.getStats();
    assert.equal(hostedStats.error, null);
    assert.equal(hostedStats.status, undefined);
    assert.equal(hostedStats.statusMessage, undefined);
    assert.equal(layerFeedState(hostedStats), 'nominal');
    assert.equal(
      layer.getRowControls().summary.status,
      'Static overlay · 2025 embeddings',
    );

    // Returning to a non-hosting map stack restores guidance without error.
    currentHost = { collection: null, kind: 'none' };
    layer.attachTileset(null);
    const hiddenAgain = layer.getStats();
    assert.equal(hiddenAgain.error, null);
    assert.equal(hiddenAgain.status, 'idle');
    assert.equal(hiddenAgain.statusMessage, NO_IMAGERY_HOST);
    assert.equal(layerFeedState(hiddenAgain), 'nominal');

    layer.disable();
    const disabledStats = layer.getStats();
    assert.equal(disabledStats.status, undefined);
    assert.equal(disabledStats.statusMessage, undefined);
    layer.destroy();
  }
});

test('genuine imagery failures still surface as error and DEGRADED or UNAVAILABLE', async () => {
  // Initial load failure (no prior snapshot) -> UNAVAILABLE.
  const initial = harness(createLandCharacterLayer, {
    source: {
      getSnapshot: async () => {
        throw new Error('Overlay PNG missing');
      },
    },
  });
  initial.layer.enable();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const initialStats = initial.layer.getStats();
  assert.equal(initialStats.error, 'Overlay PNG missing');
  assert.equal(initialStats.status, undefined);
  assert.equal(initialStats.statusMessage, undefined);
  assert.equal(layerFeedState(initialStats), 'unavailable');
  assert.equal(
    normalizeLayerLoading({
      id: initial.layer.id,
      name: initial.layer.name,
      enabled: true,
      stats: initialStats,
    }).degraded,
    true,
  );
  initial.layer.destroy();

  // Subsequent failure after prior data (even from guidance state) -> DEGRADED.
  let shouldFail = false;
  const degraded = harness(createLandChangeLayer, {
    host: () => ({ collection: null, kind: 'none' }),
    source: {
      getSnapshot: async () => {
        if (shouldFail) throw new Error('Overlay fetch failed');
        return snapshot;
      },
    },
  });
  degraded.layer.enable();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(layerFeedState(degraded.layer.getStats()), 'nominal');

  shouldFail = true;
  assert.equal(await degraded.layer.update(), false);
  const degradedStats = degraded.layer.getStats();
  assert.equal(degradedStats.error, 'Overlay fetch failed');
  assert.equal(degradedStats.status, undefined);
  assert.equal(degradedStats.statusMessage, undefined);
  assert.equal(layerFeedState(degradedStats), 'degraded');
  assert.equal(
    degraded.layer.getRowControls().summary.status,
    'Overlay fetch failed',
  );
  degraded.layer.destroy();

  // Genuine Cesium imagery attach failure -> error / DEGRADED.
  const attachFail = harness(createLandCharacterLayer, {
    addImageryProvider() {
      throw new Error('Imagery provider rejected');
    },
  });
  attachFail.layer.enable();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const attachStats = attachFail.layer.getStats();
  assert.equal(attachStats.error, 'Imagery provider rejected');
  assert.equal(attachStats.status, undefined);
  assert.equal(layerFeedState(attachStats), 'degraded');
  attachFail.layer.destroy();
});
