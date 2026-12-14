/**
 * Water-stack coverage pins for the local tide/flood gauges.
 *
 * Fixtures are trimmed copies of the live NWPS bbox response taken
 * 2026-12-13 (~14:00–14:30 UTC): all seven catalog LIDs were present and
 * reporting. Nothing here touches the network. The eighth catalog
 * station, CMAN4, is pinned on the NDBC side (server/providers/ndbc.test.mjs)
 * because CMAN4 is an NDBC realtime2 station, not an NWPS expectation.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NWPS_EXPECTED_LIDS,
  crossCorroborateGauges,
  nwpsCatalogCoverage,
} from './gauges.js';

// Live-shaped NWPS bbox entries (status.observed verbatim in shape).
const bboxGauge = (lid, name, primary, validTime) => ({
  lid,
  name,
  latitude: 39.0,
  longitude: -74.8,
  state: { abbreviation: 'NJ' },
  status: {
    observed: {
      primary,
      primaryUnit: 'ft',
      validTime,
      floodCategory: 'no_flooding',
    },
    forecast: {},
  },
});

const LIVE_BBOX_2026_12_13 = [
  bboxGauge(
    'CAPN4',
    'Cape May Harbor at Cape May Harbor (IN MLLW)',
    4.59,
    '2026-12-13T14:06:00Z',
  ),
  bboxGauge(
    'SHBN4',
    'Great Channel at Stone Harbor (IN MLLW)',
    4.32,
    '2026-12-13T14:18:00Z',
  ),
  bboxGauge(
    'ONCN4',
    'Great Egg Harbor Bay at Ocean City (IN MLLW)',
    3.91,
    '2026-12-13T14:24:00Z',
  ),
  bboxGauge(
    'AVLN4',
    'Ingram Thorofare at Avalon (IN MLLW)',
    3.73,
    '2026-12-13T13:24:00Z',
  ),
  bboxGauge(
    'SICN4',
    'Ludlum Thorofare at Sea Isle City (IN MLLW)',
    3.94,
    '2026-12-13T14:00:00Z',
  ),
  bboxGauge(
    'SDNN4',
    'Sluice Creek at S. Dennis (IN MLLW)',
    4.67,
    '2026-12-13T14:24:00Z',
  ),
  bboxGauge(
    'TUKN4',
    'Tuckahoe River at Tuckahoe',
    4.22,
    '2026-12-13T14:20:00Z',
  ),
  // Non-catalog gauges share the bbox; they must not affect coverage.
  bboxGauge('ACYN4', 'Atlantic City (IN MLLW)', 4.64, '2026-12-13T14:06:00Z'),
  bboxGauge('CMAN4', 'Delaware Bay at Cape May (IN MLLW)', 4.96, '2026-12-13T14:30:00Z'),
];

test('the NWPS catalog is exactly the seven verified in-county LIDs', () => {
  assert.deepEqual(NWPS_EXPECTED_LIDS, [
    'CAPN4',
    'SHBN4',
    'ONCN4',
    'AVLN4',
    'SICN4',
    'SDNN4',
    'TUKN4',
  ]);
  // CMAN4 is the eighth catalog station but belongs to NDBC/CO-OPS.
  assert.equal(NWPS_EXPECTED_LIDS.includes('CMAN4'), false);
});

test('nwpsCatalogCoverage finds every catalog LID in the live-shaped bbox fixture', () => {
  const coverage = nwpsCatalogCoverage(LIVE_BBOX_2026_12_13);
  assert.deepEqual(coverage.present, [...NWPS_EXPECTED_LIDS]);
  assert.deepEqual(coverage.missing, []);
});

test('nwpsCatalogCoverage names a catalog LID that drops out of the bbox', () => {
  const withoutTuk = LIVE_BBOX_2026_12_13.filter((g) => g.lid !== 'TUKN4');
  const coverage = nwpsCatalogCoverage(withoutTuk);
  assert.deepEqual(coverage.missing, ['TUKN4']);
  assert.deepEqual(
    coverage.present,
    NWPS_EXPECTED_LIDS.filter((lid) => lid !== 'TUKN4'),
  );
  assert.deepEqual(nwpsCatalogCoverage([]).missing, [...NWPS_EXPECTED_LIDS]);
  assert.deepEqual(nwpsCatalogCoverage(null).missing, [
    ...NWPS_EXPECTED_LIDS,
  ]);
});

const capeMayPair = ({ coopsStatus, nwpsStatus }) => [
  {
    id: 'nwps:CAPN4',
    kind: 'flood-gauge',
    title: 'Cape May Harbor at Cape May Harbor',
    tidal: true,
    status: nwpsStatus,
    observed:
      nwpsStatus === 'observed'
        ? {
            value: 4.59,
            unit: 'ft',
            time: '2026-12-13T14:06:00Z',
            category: 'no_flooding',
          }
        : null,
    worstCategory: null,
  },
  {
    id: 'coops:8536110',
    kind: 'tide-station',
    title: 'Cape May, NJ',
    status: coopsStatus,
    observed:
      coopsStatus === 'observed'
        ? {
            value: 5.21,
            unit: 'ft',
            time: '2026-12-13T14:48:00Z',
            quality: 'preliminary',
          }
        : null,
  },
];

test('crossCorroborateGauges backfills CO-OPS 8536110 from NWPS when CO-OPS is not reporting', () => {
  const features = capeMayPair({
    coopsStatus: 'not-reporting',
    nwpsStatus: 'observed',
  });
  crossCorroborateGauges(features);
  const coops = features.find((f) => f.id === 'coops:8536110');
  assert.equal(coops.status, 'observed');
  assert.equal(coops.observed.value, 4.59);
  assert.equal(coops.observed.quality, 'corroborated-nwps');
  assert.equal(coops.corroboratedBy, 'NOAA NWPS (CAPN4)');
});

test('crossCorroborateGauges backfills NWPS CAPN4 from CO-OPS when NWPS is not reporting', () => {
  const features = capeMayPair({
    coopsStatus: 'observed',
    nwpsStatus: 'not-reporting',
  });
  crossCorroborateGauges(features);
  const nwps = features.find((f) => f.id === 'nwps:CAPN4');
  assert.equal(nwps.status, 'observed');
  assert.equal(nwps.observed.value, 5.21);
  assert.equal(nwps.corroboratedBy, 'NOAA CO-OPS (8536110)');
});

test('crossCorroborateGauges tags both sisters when both report, and leaves both down alone', () => {
  const both = capeMayPair({ coopsStatus: 'observed', nwpsStatus: 'observed' });
  crossCorroborateGauges(both);
  assert.equal(
    both.find((f) => f.id === 'coops:8536110').corroboratedBy,
    'NOAA CO-OPS + NWPS',
  );
  assert.equal(
    both.find((f) => f.id === 'nwps:CAPN4').corroboratedBy,
    'NOAA NWPS + CO-OPS',
  );

  const neither = capeMayPair({
    coopsStatus: 'not-reporting',
    nwpsStatus: 'not-reporting',
  });
  crossCorroborateGauges(neither);
  assert.equal(
    neither.find((f) => f.id === 'coops:8536110').status,
    'not-reporting',
  );
  assert.equal(neither.find((f) => f.id === 'nwps:CAPN4').status, 'not-reporting');
});
