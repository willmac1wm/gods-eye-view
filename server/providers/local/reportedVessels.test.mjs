/**
 * The reported-vessel probability model + normalizer. Fixture reports
 * only (an invented cutter on fixture dates); nothing touches the
 * network or the sidecar. The fixture "now" is 2026-12-14T12:00:00Z.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deadReckon,
  estimateReport,
  normalizeReportedVessels,
  reportedVesselConfig,
} from './reportedVessels.js';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const CONFIG = reportedVesselConfig({});

const REPORT = {
  vessel: 'USCGC Fixture (WMEC 000)',
  vessel_key: 'uscgc fixture (wmec 000)',
  reported_at: '2026-12-14T10:00:00Z',
  reported_at_ms: Date.parse('2026-12-14T10:00:00Z'),
  lat: 38.95,
  lon: -74.9,
  area: null,
  position_kind: 'position',
  course_deg: null,
  speed_kt: null,
  source: 'Fixture release',
  source_ref: 'fixture://release/1',
  text: null,
  uncertainty_nm: null,
};

test('config defaults are the documented model constants', () => {
  assert.deepEqual(CONFIG, {
    defaultUncertaintyNm: 5,
    areaUncertaintyNm: 15,
    defaultSpeedKt: 15,
    maxRadiusNm: 100,
    ttlHours: 48,
  });
});

test('dead reckoning moves the point along the course', () => {
  const east = deadReckon(38.95, -74.9, 90, 10, 1);
  assert.ok(east.lon > -74.9 + 0.2 && east.lon < -74.9 + 0.23, east.lon);
  assert.ok(Math.abs(east.lat - 38.95) < 0.01, east.lat);
  const north = deadReckon(38.95, -74.9, 0, 10, 1);
  assert.ok(Math.abs(north.lat - (38.95 + 10 / 60)) < 0.002, north.lat);
  assert.ok(Math.abs(north.lon - -74.9) < 0.002, north.lon);
  // No course, no speed, or no elapsed time: the point stays put.
  assert.deepEqual(deadReckon(38.95, -74.9, null, 10, 1), {
    lat: 38.95,
    lon: -74.9,
  });
  assert.deepEqual(deadReckon(38.95, -74.9, 90, 10, 0), {
    lat: 38.95,
    lon: -74.9,
  });
});

test('at report time the radius is the report uncertainty', () => {
  const at0 = estimateReport(REPORT, REPORT.reported_at_ms, CONFIG);
  assert.equal(at0.radiusNm, 5); // position default
  assert.equal(at0.ageHours, 0);
  assert.equal(at0.lat, 38.95);
  const stated = estimateReport(
    { ...REPORT, uncertainty_nm: 3 },
    REPORT.reported_at_ms,
    CONFIG,
  );
  assert.equal(stated.radiusNm, 3);
  const area = estimateReport(
    { ...REPORT, position_kind: 'area', area: 'Delaware Bay' },
    REPORT.reported_at_ms,
    CONFIG,
  );
  assert.equal(area.radiusNm, 15); // named-area default
});

test('the circle grows with age at the reported or planning speed', () => {
  const grown = estimateReport(REPORT, NOW, CONFIG); // 2 h old, no speed
  assert.equal(grown.radiusNm, 5 + 15 * 2);
  const ownSpeed = estimateReport(
    { ...REPORT, course_deg: 90, speed_kt: 10 },
    NOW,
    CONFIG,
  );
  assert.equal(ownSpeed.radiusNm, 5 + 10 * 2);
});

test('with course and speed the centre dead-reckons', () => {
  const moved = estimateReport(
    { ...REPORT, course_deg: 0, speed_kt: 10 },
    NOW,
    CONFIG,
  );
  assert.ok(moved.lat > 38.95 + 0.3, moved.lat); // 20 nm north in 2 h
  const noCourse = estimateReport({ ...REPORT, speed_kt: 10 }, NOW, CONFIG);
  assert.equal(noCourse.lat, 38.95); // speed alone never moves the centre
  assert.equal(noCourse.lon, -74.9);
});

test('the radius is capped and reports expire', () => {
  const old = {
    ...REPORT,
    reported_at_ms: NOW - 47 * 3600_000,
    reported_at: new Date(NOW - 47 * 3600_000).toISOString(),
  };
  assert.equal(estimateReport(old, NOW, CONFIG).radiusNm, 100); // capped
  const expired = {
    ...REPORT,
    reported_at_ms: NOW - 49 * 3600_000,
    reported_at: new Date(NOW - 49 * 3600_000).toISOString(),
  };
  assert.equal(estimateReport(expired, NOW, CONFIG), null);
  assert.equal(estimateReport({ ...REPORT, lat: null }, NOW, CONFIG), null);
});

test('normalize drops expired, keeps the newest per vessel, shapes features', () => {
  const older = { ...REPORT, lat: 38.9 };
  const newer = {
    ...REPORT,
    reported_at: '2026-12-14T11:00:00Z',
    reported_at_ms: Date.parse('2026-12-14T11:00:00Z'),
    lat: 38.97,
    source_ref: 'https://example.invalid/release',
  };
  const expired = {
    ...REPORT,
    vessel: 'USCGC Long Gone',
    vessel_key: 'uscgc long gone',
    reported_at_ms: NOW - 72 * 3600_000,
    reported_at: new Date(NOW - 72 * 3600_000).toISOString(),
  };
  const features = normalizeReportedVessels(
    { schema: 'vessel-reports/1', reports: [older, expired, newer] },
    NOW,
    CONFIG,
  );
  assert.equal(features.length, 1);
  const [f] = features;
  assert.equal(f.title, 'USCGC Fixture (WMEC 000)');
  assert.equal(f.status, 'reported');
  assert.equal(f.color, '#ffb020');
  assert.equal(f.geometry.lat, 38.97); // the newer report's position
  assert.equal(f.circleRadiusNm, 5 + 15); // 1 h old at the planning speed
  assert.equal(f.ageText, '1 h ago');
  assert.equal(f.link, 'https://example.invalid/release');
  // A non-URL source reference never becomes a link.
  const [g] = normalizeReportedVessels({ reports: [REPORT] }, NOW, CONFIG);
  assert.equal(g.link, null);
  assert.equal(g.sourceRef, 'fixture://release/1');
});

test('an empty store normalizes to no features', () => {
  assert.deepEqual(normalizeReportedVessels({ reports: [] }, NOW, CONFIG), []);
  assert.deepEqual(normalizeReportedVessels(null, NOW, CONFIG), []);
});
