/**
 * The Telraam parser and not-configured path. The Telraam API returns
 * 403 without a token (verified live 2026-12-14), so NO live capture
 * exists to fixture from: the fixture is hand-built to the documented
 * Telraam API v1 segments/all shape (a FeatureCollection of LineString
 * segments with per-mode counts) — one segment inside the county box,
 * one in Brussels (the network's home turf), one geometry-less. It is
 * a shape test, NOT recorded data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  notConfiguredResult,
  parseTelraamSegments,
  telraamApiKey,
} from './telraam.js';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./telraam.fixture.json', import.meta.url), 'utf8'),
);

test('only in-box segments surface, with per-mode totals from their snapshots', () => {
  const { features, summary } = parseTelraamSegments(FIXTURE);
  assert.equal(summary.configured, true);
  // 3 fixture segments, one geometry-less (skipped) -> 2 parsed.
  assert.equal(summary.segmentsTotal, 2);
  assert.equal(summary.segmentsInArea, 1);
  assert.deepEqual(summary.totals, {
    car: 42,
    bike: 3,
    pedestrian: 7,
    lorry: 2,
  });
  assert.equal(summary.newestSnapshot, '2026-12-14T13:00:00Z');
  assert.equal(features.length, 1);
  assert.equal(features[0].id, 'telraam:900000001');
  assert.equal(features[0].kind, 'traffic-count-segment');
  // Centroid of the in-box segment's two endpoints.
  assert.deepEqual(features[0].geometry.coordinates, [-74.98, 39.031]);
});

test('an all-foreign payload yields zero in-area segments, honestly', () => {
  const payload = {
    type: 'FeatureCollection',
    features: [FIXTURE.features[1]],
  };
  const { features, summary } = parseTelraamSegments(payload);
  assert.equal(summary.segmentsTotal, 1);
  assert.equal(summary.segmentsInArea, 0);
  assert.equal(features.length, 0);
  assert.deepEqual(summary.totals, {
    car: 0,
    bike: 0,
    pedestrian: 0,
    lorry: 0,
  });
});

test('empty and malformed payloads parse to an empty summary', () => {
  for (const payload of [null, undefined, {}, { features: 'nope' }, []]) {
    const { features, summary } = parseTelraamSegments(payload);
    assert.equal(features.length, 0);
    assert.equal(summary.segmentsInArea, 0);
  }
});

test('the API token comes from the environment only, trimmed, never defaulted', () => {
  assert.equal(telraamApiKey({}), '');
  assert.equal(telraamApiKey({ TELRAAM_API_KEY: '  tok123 ' }), 'tok123');
  assert.equal(telraamApiKey({ TELRAAM_API_KEY: '' }), '');
});

test('without a token the source reports not-configured and fakes nothing', () => {
  const result = notConfiguredResult();
  assert.equal(result.status, 'unavailable');
  assert.match(result.note, /not configured/);
  assert.match(result.note, /TELRAAM_API_KEY/);
  assert.match(result.note, /403/);
  assert.equal(result.features.length, 0);
  assert.equal(result.summary.configured, false);
});
