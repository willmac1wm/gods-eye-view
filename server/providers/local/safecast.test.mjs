/**
 * The Safecast baseline parser against real API rows. The fixture is a
 * trimmed copy of the live response fetched 2026-12-14 from
 * api.safecast.org/measurements.json (200 km around 39.15,-74.85): every
 * row is a July 2017 mobile-survey measurement near Alexandria, VA —
 * which is exactly the coverage truth this source exists to state.
 * Nothing here touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSafecastMeasurements } from './safecast.js';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./safecast.fixture.json', import.meta.url), 'utf8'),
);
/** "Now" for the fixture: the live fetch moment, 2026-12-14. */
const NOW = Date.parse('2026-12-14T20:50:00Z');

test('nearest measurement is the closest 2017 survey point, labelled historical', () => {
  const { nearest, count } = parseSafecastMeasurements(FIXTURE, NOW);
  assert.equal(count, 6);
  assert.equal(nearest.id, 89448497);
  assert.equal(nearest.value, 29);
  assert.equal(nearest.unit, 'cpm');
  assert.equal(nearest.capturedAt, '2017-07-11T21:10:45.000Z');
  assert.ok(nearest.distanceKm > 178 && nearest.distanceKm < 181);
  assert.ok(nearest.ageDays > 3400);
  assert.equal(nearest.historical, true);
});

test('newest measurement in the pull is reported separately from nearest', () => {
  const { newest } = parseSafecastMeasurements(FIXTURE, NOW);
  assert.equal(newest.id, 90555743);
  assert.equal(newest.capturedAt, '2017-07-29T22:09:46.000Z');
  assert.equal(newest.value, 27);
});

test('no row is anywhere near the county — the baseline is distant by construction', () => {
  const { nearest } = parseSafecastMeasurements(FIXTURE, NOW);
  assert.ok(
    nearest.distanceKm > 75,
    'nearest Safecast evidence is far outside the county watch area',
  );
});

test('malformed rows are skipped, never guessed at', () => {
  const rows = [
    {
      id: 1,
      value: 30,
      unit: 'cpm',
      captured_at: '2020-01-01T00:00:00Z',
      latitude: null,
      longitude: -77,
    },
    {
      id: 2,
      value: 'high',
      unit: 'cpm',
      captured_at: '2020-01-01T00:00:00Z',
      latitude: 38.8,
      longitude: -77,
    },
    {
      id: 3,
      value: 30,
      unit: 'cpm',
      captured_at: 'not-a-date',
      latitude: 38.8,
      longitude: -77,
    },
    null,
    'junk',
  ];
  const { nearest, newest, count } = parseSafecastMeasurements(rows, NOW);
  assert.equal(count, 0);
  assert.equal(nearest, null);
  assert.equal(newest, null);
});

test('empty and non-array input yield an empty baseline', () => {
  assert.deepEqual(parseSafecastMeasurements([], NOW), {
    nearest: null,
    newest: null,
    count: 0,
  });
  assert.deepEqual(parseSafecastMeasurements(undefined, NOW), {
    nearest: null,
    newest: null,
    count: 0,
  });
});
