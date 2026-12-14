import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  MASSOUTAGE_SOURCE,
  OUTAGE_COUNTIES,
  shapeCountyOutages,
  shapeLocalOutages,
} from './outages.js';

// Payload shapes are the MassOutage live shapes recorded in
// server/providers/outages.test.mjs (live-verified 2026-11-16).
const COUNTY = {
  data: {
    fips: '34009',
    customers_out: 99,
    customers_tracked: 113764,
    pct: 0.09,
    incident_count: 4,
    worst_etr: '2026-11-16T19:00:00.000Z',
    as_of: '2026-11-16T16:55:24.272Z',
  },
  meta: { live: { status: 'ok' } },
};

const AREAS = {
  data: [
    {
      utility_key: '963',
      utility_name: 'Atlantic City Electric Co',
      area_type: 'muni',
      name: 'OCEAN CITY',
      customers_served: 22014,
      customers_out: 85,
      masked_outages: 0,
      incident_count: 1,
      etr: '2026-11-16T19:00:00.000Z',
      bbox: [-74.6552594577, 39.2068500528, -74.5402959701, 39.3100966021],
      as_of: '2026-11-16T17:00:41.427Z',
      pct_out: 0.386,
    },
  ],
  as_of: '2026-11-16T17:00:41.427Z',
};

test('counties are Cape May, Atlantic and Cumberland by FIPS', () => {
  assert.deepEqual(
    OUTAGE_COUNTIES.map((c) => [c.fips, c.name]),
    [
      ['34009', 'Cape May'],
      ['34001', 'Atlantic'],
      ['34011', 'Cumberland'],
    ],
  );
});

test('county summary keeps the local shape: county/out/served/outages/etr', () => {
  const { county } = shapeCountyOutages(OUTAGE_COUNTIES[0], COUNTY, AREAS);
  assert.deepEqual(county, {
    county: 'Cape May',
    out: 99,
    served: 113764,
    outages: 4,
    etr: '2026-11-16T19:00:00.000Z',
  });
});

test('town feature: bbox centre geometry, counts, colour, label, showOnMap', () => {
  const { features } = shapeCountyOutages(OUTAGE_COUNTIES[0], COUNTY, AREAS);
  assert.equal(features.length, 1);
  const [f] = features;
  assert.equal(f.id, 'massoutage:34009:OCEAN CITY');
  assert.equal(f.kind, 'outage-town');
  assert.equal(f.title, 'Ocean City');
  assert.equal(f.county, 'Cape May');
  assert.equal(f.customersOut, 85);
  assert.equal(f.customersServed, 22014);
  assert.equal(f.percentOut, 0.4);
  assert.equal(f.outageCount, 1);
  assert.equal(f.etr, '2026-11-16T19:00:00.000Z');
  assert.equal(f.observedAt, '2026-11-16T17:00:41.427Z');
  assert.equal(f.color, '#ff9f1a');
  assert.equal(f.label, 'Ocean City · 85 out');
  assert.equal(f.showOnMap, true);
  assert.equal(f.geometry.type, 'Point');
  assert.ok(Math.abs(f.geometry.lat - 39.25847332745) < 1e-9);
  assert.ok(Math.abs(f.geometry.lon - -74.5977777139) < 1e-9);
});

test('quiet county: zero out, no areas, served unknown when untracked', () => {
  const quiet = {
    data: { fips: '34001', customers_out: 0, incident_count: 0 },
    meta: { live: { status: 'ok' } },
  };
  const { county, features } = shapeCountyOutages(OUTAGE_COUNTIES[1], quiet, {
    data: [],
    as_of: null,
  });
  assert.deepEqual(county, {
    county: 'Atlantic',
    out: 0,
    served: null,
    outages: 0,
    etr: null,
  });
  assert.deepEqual(features, []);
});

test('shapeLocalOutages aggregates counties, totals and report time', () => {
  const result = shapeLocalOutages([
    { county: OUTAGE_COUNTIES[0], countyPayload: COUNTY, areasPayload: AREAS },
    {
      county: OUTAGE_COUNTIES[1],
      countyPayload: { data: { customers_out: 0, incident_count: 0 } },
      areasPayload: { data: [] },
    },
  ]);
  assert.equal(result.summary.totalOut, 99);
  assert.equal(result.summary.townsWithOutages, 1);
  assert.equal(result.summary.reportGenerated, '2026-11-16T16:55:24.272Z');
  assert.equal(result.summary.counties.length, 2);
  assert.equal(result.features.length, 1);
});

test('source framing credits MassOutage as an unofficial aggregate', () => {
  assert.match(MASSOUTAGE_SOURCE.name, /MassOutage/);
  assert.match(MASSOUTAGE_SOURCE.license, /CC BY 4\.0/);
  assert.match(MASSOUTAGE_SOURCE.license, /not utility-authoritative/);
});

test('the Exelon/Kubra upstream is gone from this source file', () => {
  const text = readFileSync(new URL('./outages.js', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /phi-ace\.outagemaps\.com/);
  assert.doesNotMatch(text, /outagemap\.atlanticcityelectric\.com/);
  assert.doesNotMatch(text, /stormcenters\//);
  assert.doesNotMatch(text, /Mozilla\/5\.0/);
  assert.doesNotMatch(text, /nominatim/i);
});
