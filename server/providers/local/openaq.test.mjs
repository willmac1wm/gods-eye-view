/**
 * The OpenAQ source against the documented v3 response shape
 * (docs.openaq.org, checked 2026-12-14). A live capture needs the free
 * API key, so the location/sensor ids below are fixture values; the
 * station names, coordinates and parameter sets are the real NJ DEP
 * sites from the department's Ambient Air Monitoring Network Assessment
 * 2025 (Millville AQS 34-011-0007, Atlantic City 34-001-1006,
 * Brigantine 34-001-0006). Nothing here touches the network except the
 * stubbed-fetch test, which uses its own fake.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OPENAQ_NOT_CONFIGURED_NOTE,
  aqiCategory,
  aqiForParameter,
  fetchOpenAqAirQuality,
  openAqApiKey,
  selectOpenAqLocations,
  shapeOpenAqFeatures,
  summarizeOpenAq,
  toCanonicalUnits,
} from './openaq.js';

/** "Now" for the fixtures: latest readings are stamped 18:00 UTC. */
const NOW = Date.parse('2026-12-14T19:30:00Z');
const FRESH = '2026-12-14T18:00:00Z';
const STALE = '2026-12-14T10:00:00Z';

const LOCATIONS = {
  meta: { name: 'openaq-api', page: 1, limit: 100, found: 5 },
  results: [
    {
      id: 9003,
      name: 'Brigantine',
      locality: 'Galloway',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: true,
      provider: { id: 9, name: 'AirNow' },
      owner: { id: 1, name: 'New Jersey Department of Environmental Protection' },
      coordinates: { latitude: 39.464872, longitude: -74.448736 },
      sensors: [
        { id: 301, name: 'o3 ppm', parameter: { id: 3, name: 'o3', units: 'ppb', displayName: 'O₃' } },
        { id: 302, name: 'pm25 µg/m³', parameter: { id: 2, name: 'pm25', units: 'µg/m³', displayName: 'PM2.5' } },
        { id: 303, name: 'so2 ppb', parameter: { id: 6, name: 'so2', units: 'ppb', displayName: 'SO₂' } },
      ],
      datetimeLast: { utc: STALE, local: '2026-12-14T05:00:00-05:00' },
    },
    {
      id: 9001,
      name: 'Millville',
      locality: 'Millville',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: true,
      provider: { id: 9, name: 'AirNow' },
      owner: { id: 1, name: 'New Jersey Department of Environmental Protection' },
      coordinates: { latitude: 39.422273, longitude: -75.025204 },
      sensors: [
        { id: 101, name: 'pm25 µg/m³', parameter: { id: 2, name: 'pm25', units: 'µg/m³', displayName: 'PM2.5' } },
        { id: 102, name: 'o3 ppb', parameter: { id: 3, name: 'o3', units: 'ppb', displayName: 'O₃' } },
        { id: 103, name: 'no2 ppb', parameter: { id: 5, name: 'no2', units: 'ppb', displayName: 'NO₂' } },
      ],
      datetimeLast: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' },
    },
    {
      // A low-cost crowd sensor in the same box: NOT a government
      // monitor, so this source must not present it as one.
      id: 9100,
      name: 'Backyard sensor, Ocean City',
      locality: 'Ocean City',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: false,
      provider: { id: 40, name: 'PurpleAir' },
      owner: { id: 2, name: 'Unknown' },
      coordinates: { latitude: 39.2776, longitude: -74.5746 },
      sensors: [
        { id: 401, name: 'pm25 µg/m³', parameter: { id: 2, name: 'pm25', units: 'µg/m³', displayName: 'PM2.5' } },
      ],
      datetimeLast: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' },
    },
    {
      id: 9002,
      name: 'Atlantic City',
      locality: 'Atlantic City',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: true,
      provider: { id: 9, name: 'AirNow' },
      owner: { id: 1, name: 'New Jersey Department of Environmental Protection' },
      coordinates: { latitude: 39.36326, longitude: -74.431 },
      sensors: [
        { id: 201, name: 'pm25 µg/m³', parameter: { id: 2, name: 'pm25', units: 'µg/m³', displayName: 'PM2.5' } },
      ],
      datetimeLast: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' },
    },
    {
      // A real monitor, but far outside the region box (Newark).
      id: 9200,
      name: 'Newark Firehouse',
      locality: 'Newark',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: true,
      provider: { id: 9, name: 'AirNow' },
      owner: { id: 1, name: 'New Jersey Department of Environmental Protection' },
      coordinates: { latitude: 40.720989, longitude: -74.192892 },
      sensors: [
        { id: 501, name: 'pm25 µg/m³', parameter: { id: 2, name: 'pm25', units: 'µg/m³', displayName: 'PM2.5' } },
      ],
      datetimeLast: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' },
    },
    {
      // Duplicate of Millville under the same id: kept once.
      id: 9001,
      name: 'Millville',
      locality: 'Millville',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: true,
      provider: { id: 9, name: 'AirNow' },
      owner: { id: 1, name: 'New Jersey Department of Environmental Protection' },
      coordinates: { latitude: 39.422273, longitude: -75.025204 },
      sensors: [],
      datetimeLast: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' },
    },
  ],
};

const LATEST = new Map([
  [
    9001,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 3 },
      results: [
        { sensorsId: 101, locationsId: 9001, value: 10.2, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.422273, longitude: -75.025204 } },
        { sensorsId: 102, locationsId: 9001, value: 31, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.422273, longitude: -75.025204 } },
        { sensorsId: 103, locationsId: 9001, value: 8, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.422273, longitude: -75.025204 } },
      ],
    },
  ],
  [
    9002,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 1 },
      results: [
        { sensorsId: 201, locationsId: 9002, value: 4.4, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.36326, longitude: -74.431 } },
      ],
    },
  ],
  [
    9003,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 2 },
      results: [
        { sensorsId: 301, locationsId: 9003, value: 28, datetime: { utc: STALE, local: '2026-12-14T05:00:00-05:00' }, coordinates: { latitude: 39.464872, longitude: -74.448736 } },
        { sensorsId: 302, locationsId: 9003, value: 6.1, datetime: { utc: STALE, local: '2026-12-14T05:00:00-05:00' }, coordinates: { latitude: 39.464872, longitude: -74.448736 } },
      ],
    },
  ],
]);

test('only government monitors in the region are kept, nearest first', () => {
  const locations = selectOpenAqLocations(LOCATIONS);
  assert.deepEqual(
    locations.map((l) => l.name),
    ['Millville', 'Atlantic City', 'Brigantine'],
  );
  assert.deepEqual(
    locations.map((l) => l.distanceKm),
    [34, 43, 49],
  );
  const millville = locations[0];
  assert.equal(millville.provider, 'AirNow');
  assert.deepEqual(
    [...millville.sensors.values()].map((s) => s.parameter),
    ['pm25', 'o3', 'no2'],
  );
});

test('AQI follows the EPA breakpoint tables', () => {
  assert.equal(aqiForParameter('pm25', 9.0, 'µg/m³'), 50);
  assert.equal(aqiForParameter('pm25', 10.2, 'µg/m³'), 53);
  assert.equal(aqiForParameter('pm25', 35.4, 'µg/m³'), 100);
  assert.equal(aqiForParameter('pm10', 54, 'µg/m³'), 50);
  assert.equal(aqiForParameter('o3', 54, 'ppb'), 50);
  assert.equal(aqiForParameter('o3', 71, 'ppb'), 101);
  assert.equal(aqiForParameter('co', 4.4, 'ppm'), 50);
  assert.equal(aqiForParameter('radon', 10, 'pCi/L'), null);
  assert.equal(aqiForParameter('pm25', -1, 'µg/m³'), null);
  assert.equal(aqiForParameter('pm25', 'n/a', 'µg/m³'), null);
});

test('unit conversion: ppm and µg/m³ gas readings reach the ppb tables', () => {
  assert.equal(toCanonicalUnits('no2', 0.101, 'ppm'), 101);
  assert.equal(aqiForParameter('no2', 0.101, 'ppm'), 101);
  // 100 µg/m³ of ozone = ~51 ppb at 25 °C.
  assert.equal(Math.round(toCanonicalUnits('o3', 100, 'µg/m³')), 51);
  assert.equal(toCanonicalUnits('pm25', 0.01, 'mg/m³'), 10);
  assert.equal(toCanonicalUnits('co', 4400, 'ppb'), 4.4);
});

test('aqiCategory names the EPA bands', () => {
  assert.equal(aqiCategory(50).label, 'Good');
  assert.equal(aqiCategory(51).label, 'Moderate');
  assert.equal(aqiCategory(150).label, 'Unhealthy for sensitive groups');
  assert.equal(aqiCategory(301).label, 'Hazardous');
  assert.equal(aqiCategory(null), null);
});

test('features carry per-parameter readings, AQI and honest status', () => {
  const features = shapeOpenAqFeatures(
    selectOpenAqLocations(LOCATIONS),
    LATEST,
    NOW,
  );
  assert.equal(features.length, 3);
  const [millville, atlanticCity, brigantine] = features;
  assert.equal(millville.id, 'openaq:9001');
  assert.equal(millville.kind, 'air-quality-monitor');
  assert.equal(millville.status, 'observed');
  assert.equal(millville.observedAt, '2026-12-14T18:00:00.000Z');
  assert.equal(millville.readings.pm25.value, 10.2);
  assert.equal(millville.readings.pm25.aqi, 53);
  assert.equal(millville.readings.o3.aqi, 29);
  assert.equal(millville.aqi, 53);
  assert.equal(millville.aqiCategory, 'Moderate');
  assert.equal(millville.aqiParameter, 'pm25');
  assert.equal(millville.regional, true);
  assert.match(millville.label, /AQI 53 Moderate \(PM2\.5\) · 34 km/);
  assert.equal(atlanticCity.aqi, 24);
  assert.equal(atlanticCity.aqiCategory, 'Good');
  // Brigantine's newest reading is 9.5 h old: not-reporting, and its
  // readings are never presented as a current AQI.
  assert.equal(brigantine.status, 'not-reporting');
  assert.equal(brigantine.aqi, null);
  assert.equal(brigantine.aqiCategory, null);
  assert.match(brigantine.label, /not reporting/);
});

test('summary names the nearest monitor and the worst current AQI', () => {
  const summary = summarizeOpenAq(
    shapeOpenAqFeatures(selectOpenAqLocations(LOCATIONS), LATEST, NOW),
  );
  assert.equal(summary.monitors, 3);
  assert.equal(summary.reporting, 2);
  assert.equal(summary.regional, true);
  assert.equal(summary.nearest.title, 'Millville');
  assert.equal(summary.nearest.distanceKm, 34);
  assert.equal(summary.worst.title, 'Millville');
  assert.equal(summary.worst.aqi, 53);
});

test('no API key: not-configured status, and the network is never touched', async () => {
  let calls = 0;
  const result = await fetchOpenAqAirQuality({
    apiKey: '',
    fetchJsonImpl: async () => {
      calls += 1;
      throw new Error('must not be called');
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.note, OPENAQ_NOT_CONFIGURED_NOTE);
  assert.deepEqual(result.features, []);
  assert.equal(result.summary.monitors, 0);
});

test('openAqApiKey reads only OPENAQ_API_KEY, trimmed', () => {
  assert.equal(openAqApiKey({ OPENAQ_API_KEY: '  abc  ' }), 'abc');
  assert.equal(openAqApiKey({}), '');
  assert.equal(openAqApiKey({ OPENAQ_API_KEY: '   ' }), '');
});

test('with a key: locations are queried by bbox with the key header only', async () => {
  const seen = [];
  const fetchJsonImpl = async (url, options) => {
    seen.push([url, options]);
    if (url.includes('/locations?')) return LOCATIONS;
    const id = Number(/\/locations\/(\d+)\/latest/.exec(url)?.[1]);
    return LATEST.get(id) || { results: [] };
  };
  const result = await fetchOpenAqAirQuality({
    apiKey: 'test-key',
    fetchJsonImpl,
    now: NOW,
  });
  assert.equal(result.features.length, 3);
  assert.equal(result.summary.worst.aqi, 53);
  const [locationsCall, ...latestCalls] = seen;
  assert.match(locationsCall[0], /api\.openaq\.org\/v3\/locations\?bbox=/);
  assert.equal(locationsCall[1].headers['X-API-Key'], 'test-key');
  assert.equal(latestCalls.length, 3);
  for (const [url, options] of seen) {
    assert.ok(!url.includes('test-key'), 'key never travels in a URL');
    assert.equal(options.headers['X-API-Key'], 'test-key');
  }
});
