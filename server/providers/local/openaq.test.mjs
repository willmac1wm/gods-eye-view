/**
 * The OpenAQ source against the documented v3 response shape
 * (docs.openaq.org, checked 2026-12-14) and the live coverage verified
 * the same day with William's key: the location ids below are the REAL
 * OpenAQ ids (Millville 994, Atlantic City PM 1404141, Brigantine 828,
 * Lewes 1427, Cape May Court House Hospital 4901920) and the parameter
 * sets are what the live API reports — Lewes ozone + SO2 with NO PM2.5;
 * the hospital a low-cost PM2.5/PM1 sensor (its temperature/humidity
 * sensors are excluded, and stale besides). Sensor ids and the
 * backyard Ocean City sensor are fixture values. Station coordinates
 * are the real NJ DEP sites from the department's Ambient Air
 * Monitoring Network Assessment 2025 (Millville AQS 34-011-0007,
 * Atlantic City 34-001-1006, Brigantine 34-001-0006); the Lewes and
 * hospital coordinates are approximate to their towns. Nothing here
 * touches the network except the stubbed-fetch tests, which use their
 * own fake.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OPENAQ_NOT_CONFIGURED_NOTE,
  OPENAQ_QUERY_CENTRES,
  OPENAQ_QUERY_RADIUS_M,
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
      id: 828,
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
      id: 994,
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
      id: 1404141,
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
      // Lewes, DE (DNREC): ozone + SO2 only — NO PM2.5 (live-verified).
      id: 1427,
      name: 'Lewes',
      locality: 'Lewes',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: true,
      provider: { id: 9, name: 'AirNow' },
      owner: { id: 3, name: 'Delaware Department of Natural Resources and Environmental Control' },
      coordinates: { latitude: 38.765, longitude: -75.135 },
      sensors: [
        { id: 701, name: 'o3 ppb', parameter: { id: 3, name: 'o3', units: 'ppb', displayName: 'O₃' } },
        { id: 702, name: 'so2 ppb', parameter: { id: 6, name: 'so2', units: 'ppb', displayName: 'SO₂' } },
      ],
      datetimeLast: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' },
    },
    {
      // The one in-county entry: a LOW-COST sensor at Cape May Court
      // House Hospital (live-verified OpenAQ id). PM2.5/PM1 only — its
      // temperature/humidity sensors must never be surfaced.
      id: 4901920,
      name: 'Cape May Court House Hospital',
      locality: 'Cape May Court House',
      timezone: 'America/New_York',
      isMobile: false,
      isMonitor: false,
      provider: { id: 77, name: 'Low-cost sensor network' },
      owner: { id: 4, name: 'Cape Regional Medical Center' },
      coordinates: { latitude: 39.0855, longitude: -74.8195 },
      sensors: [
        { id: 601, name: 'pm25 µg/m³', parameter: { id: 2, name: 'pm25', units: 'µg/m³', displayName: 'PM2.5' } },
        { id: 602, name: 'pm1 µg/m³', parameter: { id: 10, name: 'pm1', units: 'µg/m³', displayName: 'PM1' } },
        { id: 603, name: 'temperature °C', parameter: { id: 21, name: 'temperature', units: '°C', displayName: 'Temperature' } },
        { id: 604, name: 'relativehumidity %', parameter: { id: 22, name: 'relativehumidity', units: '%', displayName: 'Relative humidity' } },
      ],
      datetimeLast: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' },
    },
    {
      // Duplicate of Millville under the same id: kept once.
      id: 994,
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
    994,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 3 },
      results: [
        { sensorsId: 101, locationsId: 994, value: 10.2, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.422273, longitude: -75.025204 } },
        { sensorsId: 102, locationsId: 994, value: 31, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.422273, longitude: -75.025204 } },
        { sensorsId: 103, locationsId: 994, value: 8, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.422273, longitude: -75.025204 } },
      ],
    },
  ],
  [
    1404141,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 1 },
      results: [
        { sensorsId: 201, locationsId: 1404141, value: 4.4, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.36326, longitude: -74.431 } },
      ],
    },
  ],
  [
    828,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 2 },
      results: [
        { sensorsId: 301, locationsId: 828, value: 28, datetime: { utc: STALE, local: '2026-12-14T05:00:00-05:00' }, coordinates: { latitude: 39.464872, longitude: -74.448736 } },
        { sensorsId: 302, locationsId: 828, value: 6.1, datetime: { utc: STALE, local: '2026-12-14T05:00:00-05:00' }, coordinates: { latitude: 39.464872, longitude: -74.448736 } },
      ],
    },
  ],
  [
    1427,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 2 },
      results: [
        { sensorsId: 701, locationsId: 1427, value: 30, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 38.765, longitude: -75.135 } },
        { sensorsId: 702, locationsId: 1427, value: 4, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 38.765, longitude: -75.135 } },
      ],
    },
  ],
  [
    4901920,
    {
      meta: { name: 'openaq-api', page: 1, limit: 100, found: 2 },
      results: [
        // PM2.5 5.7 µg/m³ is the live-verified 2026-12-14 reading.
        { sensorsId: 601, locationsId: 4901920, value: 5.7, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.0855, longitude: -74.8195 } },
        { sensorsId: 602, locationsId: 4901920, value: 3.9, datetime: { utc: FRESH, local: '2026-12-14T13:00:00-05:00' }, coordinates: { latitude: 39.0855, longitude: -74.8195 } },
      ],
    },
  ],
]);

test('regulatory monitors plus in-county low-cost sensors, nearest first', () => {
  const locations = selectOpenAqLocations(LOCATIONS);
  assert.deepEqual(
    locations.map((l) => l.name),
    [
      'Cape May Court House Hospital',
      'Backyard sensor, Ocean City',
      'Millville',
      'Atlantic City',
      'Brigantine',
      'Lewes',
    ],
  );
  assert.deepEqual(
    locations.map((l) => l.distanceKm),
    [8, 28, 34, 43, 49, 49],
  );
  // Only the first two are low-cost sensors; the rest are regulatory
  // monitors. The Newark monitor (outside the box) is gone entirely.
  assert.deepEqual(
    locations.map((l) => l.lowCost),
    [true, true, false, false, false, false],
  );
  const monitors = locations.filter((l) => !l.lowCost);
  assert.deepEqual(
    monitors.map((l) => l.name),
    ['Millville', 'Atlantic City', 'Brigantine', 'Lewes'],
  );
  const millville = monitors[0];
  assert.equal(millville.provider, 'AirNow');
  assert.deepEqual(
    [...millville.sensors.values()].map((s) => s.parameter),
    ['pm25', 'o3', 'no2'],
  );
  // Lewes reports ozone + SO2 and NO PM2.5 (live-verified).
  const lewes = monitors[3];
  assert.deepEqual(
    [...lewes.sensors.values()].map((s) => s.parameter),
    ['o3', 'so2'],
  );
  // The hospital sensor keeps only its particle sensors — temperature
  // and humidity are never surfaced.
  const hospital = locations[0];
  assert.equal(hospital.id, 4901920);
  assert.deepEqual(
    [...hospital.sensors.values()].map((s) => s.parameter),
    ['pm25', 'pm1'],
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
  assert.equal(features.length, 6);
  const [hospital, ocSensor, millville, atlanticCity, brigantine, lewes] =
    features;
  // The in-county hospital sensor: local, labelled, PM-only.
  assert.equal(hospital.id, 'openaq:4901920');
  assert.equal(hospital.kind, 'air-quality-sensor');
  assert.equal(hospital.lowCost, true);
  assert.equal(hospital.regional, false);
  assert.equal(hospital.status, 'observed');
  assert.equal(hospital.readings.pm25.value, 5.7);
  assert.equal(hospital.readings.pm25.aqi, 32);
  assert.equal(hospital.readings.pm1.value, 3.9);
  assert.equal(hospital.readings.pm1.aqi, null);
  assert.equal(hospital.readings.temperature, undefined);
  assert.match(
    hospital.label,
    /low-cost sensor \(not a regulatory monitor\)/,
  );
  // A low-cost sensor with no latest payload never fabricates a reading.
  assert.equal(ocSensor.lowCost, true);
  assert.equal(ocSensor.status, 'not-reporting');
  assert.equal(ocSensor.aqi, null);
  assert.equal(millville.id, 'openaq:994');
  assert.equal(millville.kind, 'air-quality-monitor');
  assert.equal(millville.lowCost, false);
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
  // Lewes: ozone-driven AQI, SO2 present, and no PM2.5 reading at all.
  assert.equal(lewes.status, 'observed');
  assert.equal(lewes.aqi, 28);
  assert.equal(lewes.aqiParameter, 'o3');
  assert.equal(lewes.readings.so2.value, 4);
  assert.equal(lewes.readings.pm25, undefined);
  assert.equal(lewes.distanceKm, 49);
});

test('summary: regional nearest/worst stay monitor-only; the sensor is separate', () => {
  const summary = summarizeOpenAq(
    shapeOpenAqFeatures(selectOpenAqLocations(LOCATIONS), LATEST, NOW),
  );
  assert.equal(summary.monitors, 4);
  assert.equal(summary.lowCostSensors, 2);
  assert.equal(summary.reporting, 3);
  assert.equal(summary.regional, true);
  assert.equal(summary.nearest.title, 'Millville');
  assert.equal(summary.nearest.distanceKm, 34);
  assert.equal(summary.nearest.lowCost, false);
  assert.equal(summary.localSensor.title, 'Cape May Court House Hospital');
  assert.equal(summary.localSensor.distanceKm, 8);
  assert.equal(summary.localSensor.lowCost, true);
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

test('with a key: locations are queried as 25 km radius tiles, key header only', async () => {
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
  assert.equal(result.features.length, 6);
  assert.equal(result.summary.worst.aqi, 53);
  const locationsCalls = seen.filter(([url]) => url.includes('/locations?'));
  const latestCalls = seen.filter(([url]) => url.includes('/latest'));
  // One tile per query centre, never above the v3 radius cap of
  // 25,000 m — a single wide query would silently lose stations.
  assert.equal(locationsCalls.length, OPENAQ_QUERY_CENTRES.length);
  assert.ok(OPENAQ_QUERY_RADIUS_M <= 25000);
  for (const [url] of locationsCalls) {
    assert.match(url, /api\.openaq\.org\/v3\/locations\?coordinates=/);
    assert.ok(url.includes(`radius=${OPENAQ_QUERY_RADIUS_M}`));
  }
  assert.equal(latestCalls.length, 6);
  for (const [url, options] of seen) {
    assert.ok(!url.includes('test-key'), 'key never travels in a URL');
    assert.equal(options.headers['X-API-Key'], 'test-key');
  }
});

test('one failed centre tile degrades coverage, not the whole refresh', async () => {
  const fetchJsonImpl = async (url) => {
    if (url.includes('/locations?')) {
      if (url.includes('coordinates=38.78,-75.12')) throw new Error('tile down');
      return LOCATIONS;
    }
    const id = Number(/\/locations\/(\d+)\/latest/.exec(url)?.[1]);
    return LATEST.get(id) || { results: [] };
  };
  const result = await fetchOpenAqAirQuality({
    apiKey: 'test-key',
    fetchJsonImpl,
    now: NOW,
  });
  assert.equal(result.features.length, 6);
});
