import '../../testSupport/registerDom.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalFeatureLayer } from './index.js';
import { LOCAL_LAYER_DEFINITIONS } from './definitions.js';
import { layerFeedState } from '../../data/feedState.js';
import { LayerPanel, presentLayerToggle } from '../../ui/layerPanel.js';

function createStubViewer() {
  const dataSources = [];
  return {
    dataSources: {
      add(ds) {
        dataSources.push(ds);
      },
      remove(ds) {
        const index = dataSources.indexOf(ds);
        if (index >= 0) dataSources.splice(index, 1);
      },
    },
    scene: { requestRender() {} },
  };
}

function createStubOverlayHost() {
  return {
    setVisible() {},
    setEntries() {},
    clearSource() {},
  };
}

function ebirdLayer(fetchImpl) {
  const definition = LOCAL_LAYER_DEFINITIONS.find(
    (entry) => entry.id === 'ebird-notable',
  );
  assert.ok(definition, 'ebird-notable definition must exist');
  const layer = createLocalFeatureLayer({
    ...definition,
    overlayHost: createStubOverlayHost(),
    fetchImpl,
  });
  layer.init(createStubViewer());
  layer.enable();
  return layer;
}

test('Notable Birds surfaces NOT CONFIGURED with key guidance and no last-successful-update text when keyless', async () => {
  const layer = ebirdLayer(async () => ({
    source: { name: 'eBird (Cornell Lab of Ornithology)' },
    fetchedAt: null,
    status: 'unavailable',
    note: 'eBird is not configured: a free EBIRD_API_KEY on the server enables county bird sightings.',
    features: [],
    summary: { configured: false, recentSpecies: 0, notableCount: 0 },
  }));

  assert.equal(layer.requiresKeyId, 'ebird');
  await layer.update();

  const stats = layer.getStats();
  assert.equal(stats.status, 'not-configured');
  assert.equal(stats.notConfigured, true);
  assert.equal(stats.keyRequired, true);
  assert.equal(stats.count, 0);
  assert.equal(stats.lastUpdate, null);
  assert.equal(layerFeedState(stats), 'unavailable');

  const row = {
    id: layer.id,
    name: layer.name,
    source: layer.source,
    requiresKeyId: layer.requiresKeyId,
    enabled: true,
    stats,
  };
  const toggle = presentLayerToggle(row);
  assert.equal(toggle.text, 'NOT CONFIGURED');
  assert.notEqual(toggle.text, 'ON');
  assert.equal(toggle.feedState, 'unavailable');
  assert.equal(toggle.classes['feed-unavailable'], true);
  assert.match(toggle.title, /EBIRD_API_KEY/);
  assert.match(toggle.title, /Provider Settings/);
  assert.match(toggle.ariaLabel, /NOT CONFIGURED/);

  const meta = LayerPanel.prototype._buildMetaText(row);
  assert.match(meta, /^NOT CONFIGURED · eBird · Needs EBIRD_API_KEY/);
  assert.doesNotMatch(meta, /last successful update/i);
  assert.doesNotMatch(String(stats.error || ''), /last successful update/i);
});

test('a stale cached envelope with configured: false still never shows ON or last successful update', async () => {
  const layer = ebirdLayer(async () => ({
    source: { name: 'eBird (Cornell Lab of Ornithology)' },
    fetchedAt: Date.now() - 493 * 60e3,
    status: 'unavailable',
    note: 'Last successful update 493 min ago',
    features: [],
    summary: { configured: false },
  }));

  await layer.update();
  const stats = layer.getStats();
  assert.equal(stats.status, 'not-configured');
  assert.equal(stats.notConfigured, true);
  assert.equal(stats.lastUpdate, null);
  assert.doesNotMatch(String(stats.error || ''), /last successful update/i);

  const row = {
    id: layer.id,
    name: layer.name,
    source: layer.source,
    requiresKeyId: layer.requiresKeyId,
    enabled: true,
    stats,
  };
  assert.equal(presentLayerToggle(row).text, 'NOT CONFIGURED');
  const meta = LayerPanel.prototype._buildMetaText(row);
  assert.match(meta, /^NOT CONFIGURED · eBird/);
  assert.doesNotMatch(meta, /last successful update/i);
});

test('a configured eBird source keeps live ON behavior and delayed staleness presentation', async () => {
  let envelope = {
    source: { name: 'eBird (Cornell Lab of Ornithology)' },
    fetchedAt: Date.now(),
    status: 'live',
    note: 'eBird observations within 50 km of the county centre over the last 14 days.',
    features: [
      {
        id: 'ebird:S200000004:astfly',
        geometry: { type: 'Point', lat: 38.9329, lon: -74.9591 },
        title: 'Ash-throated Flycatcher',
        label: 'Ash-throated Flycatcher',
        status: 'observed',
        observedAt: '2026-12-14 09:12',
      },
    ],
    summary: { configured: true, recentSpecies: 3, notableCount: 1 },
  };
  const layer = ebirdLayer(async () => envelope);

  await layer.update();
  const liveStats = layer.getStats();
  assert.equal(liveStats.count, 1);
  assert.equal(liveStats.notConfigured, undefined);
  assert.equal(liveStats.error, null);
  assert.ok(Number.isFinite(liveStats.lastUpdate));
  assert.equal(layerFeedState(liveStats), 'nominal');

  const liveRow = {
    id: layer.id,
    name: layer.name,
    source: layer.source,
    requiresKeyId: layer.requiresKeyId,
    enabled: true,
    stats: liveStats,
  };
  assert.equal(presentLayerToggle(liveRow).text, 'ON');
  assert.match(LayerPanel.prototype._buildMetaText(liveRow), /^eBird · /);

  // Subsequent delayed response from a configured source keeps delayed staleness wording.
  envelope = {
    ...envelope,
    status: 'delayed',
    note: 'Last successful update 180 min ago — latest refresh failed (HTTP 503)',
  };
  await layer.update();
  const delayedStats = layer.getStats();
  assert.equal(delayedStats.notConfigured, undefined);
  assert.equal(layerFeedState(delayedStats), 'degraded');
  assert.match(delayedStats.error, /Delayed — Last successful update 180 min ago/);

  const delayedRow = { ...liveRow, stats: delayedStats };
  assert.equal(presentLayerToggle(delayedRow).text, 'DEGRADED');
  assert.match(
    LayerPanel.prototype._buildMetaText(delayedRow),
    /^DEGRADED · eBird · Delayed — Last successful update 180 min ago/,
  );
});
