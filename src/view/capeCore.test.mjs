import assert from 'node:assert/strict';
import test from 'node:test';
import { REGISTERED_LAYER_IDS } from '../data/layerState.js';
import { CAPE_MAY_STARTUP_VIEW } from '../share/cameraParams.js';
import {
  CAPE_CORE_EXCLUDED,
  CAPE_CORE_LAYERS,
  capeCoreLayersRegistered,
  capeCoreViewUrl,
  createCapeCoreView,
} from './capeCore.js';
import { viewFromParams, viewToParams } from './index.js';

test('cape core layers are all registered layers', () => {
  assert.equal(capeCoreLayersRegistered(), true);
  for (const id of CAPE_CORE_LAYERS)
    assert.ok(REGISTERED_LAYER_IDS.includes(id), `${id} is not registered`);
});

test('cape core has no duplicates and stays a short list', () => {
  assert.equal(new Set(CAPE_CORE_LAYERS).size, CAPE_CORE_LAYERS.length);
  assert.ok(
    CAPE_CORE_LAYERS.length <= 20,
    `core view must stay simple, got ${CAPE_CORE_LAYERS.length} layers`,
  );
});

test('excluded layers never slip into the core view', () => {
  for (const id of Object.keys(CAPE_CORE_EXCLUDED))
    assert.ok(
      !CAPE_CORE_LAYERS.includes(id),
      `${id} is excluded from the core view (${CAPE_CORE_EXCLUDED[id]})`,
    );
});

test('the core view is the startup camera with exactly the core layers', () => {
  const view = createCapeCoreView();
  assert.equal(view.camera.lat, CAPE_MAY_STARTUP_VIEW.lat);
  assert.equal(view.camera.lon, CAPE_MAY_STARTUP_VIEW.lon);
  assert.equal(view.camera.altitude_m, CAPE_MAY_STARTUP_VIEW.alt);
  // createView returns layers in registered order; compare as sets.
  assert.deepEqual([...view.layers].sort(), [...CAPE_CORE_LAYERS].sort());
  assert.equal(view.follow, null);
  assert.deepEqual(view.annotations, []);
});

test('the core view round-trips through share-link parameters', () => {
  const view = createCapeCoreView();
  assert.deepEqual(viewFromParams(viewToParams(view)), view);
  const url = new URL(capeCoreViewUrl('https://capemaydispatch.com/'));
  assert.deepEqual(viewFromParams(new URLSearchParams(url.hash.slice(1))), view);
});
