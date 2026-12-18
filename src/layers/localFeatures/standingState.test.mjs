/**
 * Panel row state for local-features layers. A layer with ZERO features
 * shows the envelope's own note as its standing state and is never badged
 * DEGRADED for envelope age; a layer with features that goes stale keeps
 * the Delayed error and reads DEGRADED.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { layerSnapshot } from '../../data/layerSnapshot.js';
import { createLocalFeatureLayer } from './index.js';

const EMPTY_NOTE =
  'No Sensor.Community sensors are reporting in the Cape May County area. The nearest reporting station is 179 km away.';

const overlayHost = {
  setVisible() {},
  setEntries() {},
  clearSource() {},
};

async function rowFor(envelope) {
  const layer = createLocalFeatureLayer({
    id: 'standing-state-test',
    name: 'Standing State Test',
    sourceLabel: 'Test',
    endpoint: 'test',
    overlayHost,
    toRecord: (f) => ({ title: f.title }),
    fetchImpl: async () => envelope,
  });
  layer.enable();
  await layer.update();
  return layerSnapshot({
    id: layer.id,
    name: layer.name,
    enabled: true,
    stats: layer.getStats(),
  });
}

test('a zero-feature layer shows its envelope note and is not DEGRADED', async () => {
  const snap = await rowFor({
    source: { name: 'Sensor.Community' },
    fetchedAt: Date.now() - 493 * 60000,
    status: 'live',
    note: EMPTY_NOTE,
    features: [],
    summary: null,
  });
  assert.equal(snap.feedState, 'nominal');
  assert.equal(snap.error, null);
});

test('a zero-feature layer exposes the note as its standing message', async () => {
  const layer = createLocalFeatureLayer({
    id: 'standing-state-test-2',
    name: 'Standing State Test',
    sourceLabel: 'Test',
    endpoint: 'test',
    overlayHost,
    toRecord: (f) => ({ title: f.title }),
    fetchImpl: async () => ({
      source: { name: 'Sensor.Community' },
      fetchedAt: Date.now() - 493 * 60000,
      status: 'live',
      note: EMPTY_NOTE,
      features: [],
    }),
  });
  layer.enable();
  await layer.update();
  const stats = layer.getStats();
  assert.equal(stats.error, null);
  assert.equal(stats.status, 'empty');
  assert.equal(stats.statusMessage, EMPTY_NOTE);
});

test('a layer with features that goes stale still reads delayed / DEGRADED', async () => {
  const snap = await rowFor({
    source: { name: 'Sensor.Community' },
    fetchedAt: Date.now() - 493 * 60000,
    status: 'delayed',
    note: 'Last successful update 493 min ago',
    features: [{ id: 'a', title: 'Sensor A' }],
  });
  assert.equal(snap.feedState, 'degraded');
  assert.match(snap.error, /^Delayed — Last successful update 493 min ago/);
});
