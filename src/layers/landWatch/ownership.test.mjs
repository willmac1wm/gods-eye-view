import assert from 'node:assert/strict';
import test from 'node:test';
import { createLandChangeLayer, createLandCharacterLayer } from './index.js';

const snapshot = {
  imageUrl: 'https://example.test/overlay.png',
  rectangle: [-75.1, 38.9, -74.6, 39.4],
};

function harness(create) {
  const removed = [];
  const collection = {
    addImageryProvider(provider) {
      return { provider, alpha: 1 };
    },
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
    source: { getSnapshot: async () => snapshot },
    host: () => ({ collection, kind: 'globe' }),
  });
  layer.init(viewer);
  return { layer, removed };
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
