/**
 * Sensor.Community local source. The fixture is a trimmed REAL pull
 * from 2026-12-14 (area filter, 300 km around the county): three
 * stations — Long Island NY and two Washington DC suburbs — which is
 * exactly the coverage truth this source has to present honestly:
 * zero stations inside the South Jersey box, nearest 179 km away.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  parseSensorCommunity,
  pm25Color,
  stationFeature,
} from './sensorCommunity.js';

const fixture = JSON.parse(
  fs.readFileSync(new URL('./sensorCommunity.fixture.json', import.meta.url)),
);
// Five minutes after the newest fixture sample (2026-12-14T20:45:54Z).
const NOW = Date.parse('2026-12-14T20:50:00Z');

test('groups rows into stations, newest sample per sensor wins', () => {
  const stations = parseSensorCommunity(fixture, NOW);
  assert.equal(stations.length, 3);
  const dc = stations.find((s) => s.locationId === '31189');
  // PMS5003 + BME280 at one location merge into a single station.
  assert.deepEqual(dc.sensorTypes.sort(), ['BME280', 'PMS5003']);
  assert.equal(dc.reading.pm25, 0);
  assert.equal(dc.reading.pm10, 0);
  assert.equal(dc.reading.tempC, 18.25);
  assert.equal(dc.reading.humidityPct, 76.17);
  assert.equal(dc.reading.pressureHPa, 1003);
  assert.equal(dc.observedAt, '2026-12-14T20:45:54Z');
  assert.equal(dc.status, 'observed');
});

test('coverage truth: nothing in the county box, nearest is 179 km', () => {
  const stations = parseSensorCommunity(fixture, NOW);
  assert.equal(stations.filter((s) => s.inArea).length, 0);
  const nearest = stations[0];
  assert.equal(nearest.locationId, '88792');
  assert.ok(Math.abs(nearest.distanceKm - 179.1) < 1.5);
  assert.equal(nearest.reading.pm25, 0.2);
  assert.equal(nearest.reading.pm10, 0.2);
  // Distances ascend.
  assert.ok(stations[1].distanceKm > nearest.distanceKm);
  assert.ok(stations[2].distanceKm > stations[1].distanceKm);
});

test('a station whose newest sample is old is not-reporting', () => {
  const later = Date.parse('2026-12-14T22:00:00Z');
  const stations = parseSensorCommunity(fixture, later);
  assert.ok(stations.every((s) => s.status === 'not-reporting'));
});

test('pm25 colour bands follow the AQI breakpoints', () => {
  assert.equal(pm25Color(0), '#51cf66');
  assert.equal(pm25Color(12), '#51cf66');
  assert.equal(pm25Color(20), '#ffd43b');
  assert.equal(pm25Color(40), '#ff922b');
  assert.equal(pm25Color(100), '#ff6b6b');
  assert.equal(pm25Color(200), '#b04dff');
  assert.equal(pm25Color(null), '#6b7785');
});

test('stationFeature shape matches the local envelope conventions', () => {
  const stations = parseSensorCommunity(fixture, NOW);
  const f = stationFeature(stations[0]);
  assert.equal(f.id, 'sensorcommunity:88792');
  assert.equal(f.kind, 'air-quality-sensor');
  assert.deepEqual(f.geometry, { type: 'Point', lat: 40.616, lon: -73.98 });
  assert.equal(f.color, '#51cf66');
  assert.match(f.label, /PM2\.5 0\.2 µg\/m³/);
});

test('empty and malformed pulls parse to no stations', () => {
  assert.deepEqual(parseSensorCommunity([], NOW), []);
  assert.deepEqual(parseSensorCommunity(null, NOW), []);
  assert.deepEqual(
    parseSensorCommunity([{ sensor: { id: 1 }, location: {} }], NOW),
    [],
  );
});
