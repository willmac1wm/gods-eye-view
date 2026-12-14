/**
 * mPING local source against the display endpoint's real shape.
 * mping.fixture.json is a trimmed copy of a live answer from
 * GET https://mping.ou.edu/mping/api/v2/reports.geojson taken
 * 2026-12-13 (~14:52 UTC; 77 reports nationally in the rolling window,
 * none in New Jersey that day). Nothing here touches the network except
 * the handshake test, which uses a fake fetch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  MPING_TERMS_FLAG,
  fetchMpingGeoJson,
  normalizeMpingReports,
} from './mping.js';

const fixture = JSON.parse(
  fs.readFileSync(new URL('./mping.fixture.json', import.meta.url), 'utf8'),
);
// "Now" pinned inside the fixture's own window (latest obtime 2026-12-13T14:52Z-ish).
const NOW = Date.parse('2026-12-13T15:30:00Z');

test('terms flag states unverified redistribution, display/monitoring only', () => {
  assert.match(MPING_TERMS_FLAG, /UNVERIFIED with NSSL/);
  assert.match(MPING_TERMS_FLAG, /monitoring\/display use only/);
  assert.match(MPING_TERMS_FLAG, /not a licensed or redistributable feed/);
});

test('real live payload: zero reports inside the South Jersey box', () => {
  // The honest quiet-day result — the 2026-12-13 national sample had no
  // New Jersey reports at all.
  assert.deepEqual(normalizeMpingReports(fixture, { now: NOW }), []);
});

test('real reports map to features when the box covers them', () => {
  // Box around the fixture's real Ohio Valley Rain/Snow report.
  const box = { west: -82, south: 39, east: -80, north: 40.5 };
  const features = normalizeMpingReports(fixture, { box, now: NOW });
  assert.equal(features.length, 1);
  const [f] = features;
  assert.equal(f.kind, 'mping-report');
  assert.equal(f.category, 'Rain/Snow');
  assert.equal(f.description, 'Rain');
  assert.equal(f.status, 'unverified');
  assert.equal(f.terms, MPING_TERMS_FLAG);
  assert.equal(f.link, 'https://mping.ou.edu/display/');
  assert.ok(f.observedAt.startsWith('2026-12-13T'));
  assert.equal(f.geometry.type, 'Point');
});

test('Test/None placeholder categories and stale reports are dropped', () => {
  const world = { west: -180, south: -90, east: 180, north: 90 };
  const features = normalizeMpingReports(fixture, { box: world, now: NOW });
  assert.ok(features.length > 0);
  assert.ok(features.every((f) => !['Test', 'None'].includes(f.category)));
  // 12 hours later every fixture report is beyond the 6 h window.
  assert.deepEqual(
    normalizeMpingReports(fixture, {
      box: world,
      now: NOW + 12 * 3600e3,
    }),
    [],
  );
});

test('empty and malformed payloads yield no features', () => {
  assert.deepEqual(normalizeMpingReports(null, { now: NOW }), []);
  assert.deepEqual(normalizeMpingReports({}, { now: NOW }), []);
  assert.deepEqual(
    normalizeMpingReports({ features: [{ geometry: null }] }, { now: NOW }),
    [],
  );
});

test('fetch performs the display-page session handshake, then the GeoJSON GET', async () => {
  const calls = [];
  const fakeFetch = async (url, opts = {}) => {
    calls.push({ url, headers: opts.headers || {} });
    if (url.endsWith('/display/')) {
      return {
        ok: true,
        status: 200,
        headers: {
          getSetCookie: () => ['sessionid=anon123; Path=/; HttpOnly'],
          get: () => null,
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [], get: () => null },
      json: async () => fixture,
    };
  };
  const data = await fetchMpingGeoJson(fakeFetch);
  assert.equal(data, fixture);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /reports\.geojson$/);
  assert.equal(calls[1].headers.Cookie, 'sessionid=anon123');
});

test('fetch surfaces an upstream failure instead of inventing data', async () => {
  const fakeFetch = async () => ({
    ok: false,
    status: 401,
    headers: { getSetCookie: () => [], get: () => null },
  });
  await assert.rejects(() => fetchMpingGeoJson(fakeFetch), /HTTP 401/);
});
