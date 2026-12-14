/**
 * The eBird parser and not-configured path. The eBird API needs a free
 * key, so NO live capture exists to fixture from: the fixture rows are
 * hand-built to the documented eBird API v2 response shape (field names
 * and types per the API docs) with plausible Cape May December species.
 * They are a shape test, NOT recorded observations — the provider's
 * live behaviour is verified only once a key is configured.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ebirdApiKey,
  notConfiguredResult,
  parseEbirdObservations,
} from './ebird.js';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./ebird.fixture.json', import.meta.url), 'utf8'),
);

test('recent observations collapse to unique species for the panel summary', () => {
  const { summary } = parseEbirdObservations(FIXTURE.recent, FIXTURE.notable);
  assert.equal(summary.configured, true);
  // 5 recent rows, one coordinate-less (skipped), cardinal twice -> 3 species.
  assert.equal(summary.recentObservations, 4);
  assert.equal(summary.recentSpecies, 3);
  assert.equal(summary.recentSample.length, 3);
  assert.equal(summary.recentSample[0].comName, 'Northern Cardinal');
});

test('notable sightings become map features with checklist links', () => {
  const { features, summary } = parseEbirdObservations(
    FIXTURE.recent,
    FIXTURE.notable,
  );
  assert.equal(summary.notableCount, 2);
  assert.equal(features.length, 2);
  const fly = features[0];
  assert.equal(fly.id, 'ebird:S200000004:astfly');
  assert.equal(fly.kind, 'bird-sighting');
  assert.equal(fly.status, 'observed');
  assert.deepEqual(fly.geometry.coordinates, [-74.9591, 38.9329]);
  assert.equal(fly.link, 'https://ebird.org/checklist/S200000004');
  assert.equal(fly.sighting.locName, 'Cape May Point State Park');
  assert.equal(fly.observedAt, '2026-12-14 09:12');
});

test('an invalid (unreviewed, obsValid=false) record is marked unverified, not observed', () => {
  const { features } = parseEbirdObservations([], FIXTURE.notable);
  assert.equal(features[1].comName, undefined); // title carries the name
  assert.equal(features[1].title, 'Painted Bunting');
  assert.equal(features[1].status, 'unverified');
});

test('empty responses yield an empty but configured summary', () => {
  const { features, summary } = parseEbirdObservations([], []);
  assert.equal(features.length, 0);
  assert.equal(summary.configured, true);
  assert.equal(summary.recentSpecies, 0);
  assert.equal(summary.notableCount, 0);
});

test('the API key comes from the environment only, trimmed, never defaulted', () => {
  assert.equal(ebirdApiKey({}), '');
  assert.equal(ebirdApiKey({ EBIRD_API_KEY: '  abc123 ' }), 'abc123');
  assert.equal(ebirdApiKey({ EBIRD_API_KEY: '' }), '');
});

test('without a key the source reports not-configured and fakes nothing', () => {
  const result = notConfiguredResult();
  assert.equal(result.status, 'unavailable');
  assert.match(result.note, /not configured/);
  assert.match(result.note, /EBIRD_API_KEY/);
  assert.equal(result.features.length, 0);
  assert.equal(result.summary.configured, false);
  assert.equal(result.summary.recentSpecies, 0);
});
