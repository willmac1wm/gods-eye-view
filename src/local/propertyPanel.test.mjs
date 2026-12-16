import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fetchParcelAtPoint,
  fetchPropertyReport,
  focusPropertyParcel,
  propertyFocusTarget,
  propertyPickNoticeHtml,
  propertyPickTarget,
  propertyReportHtml,
  propertySearchResultsHtml,
  queuePropertyReport,
  renderPropertyTab,
  searchPropertyReports,
  setPropertyFocusHandler,
} from './propertyPanel.js';

const SAMPLE_REPORT = {
  // Mirrors the sidecar report() model exactly (nested headline,
  // sections.*, string sources) — if the API shape changes, this
  // fixture must change with it; that is the contract this file guards.
  ok: true,
  pin: '0504_94_6',
  address: '130 COUNTY RD',
  town: 'DENNIS TWP',
  county: 'CAPE MAY',
  block_lot: { mun_code: '0504', block: '94', lot: '6' },
  centroid: { lat: 39.1739, lon: -74.812 },
  disclaimer: 'Prepared from public records. This is not a title commitment, survey, or flood certification.',
  headline: {
    last_sale: { price: 245000, date: '2019-10-17', sales_code: 'Z', code_note: 'Sales code Z note.', nominal: false },
    assessment: { land: 95000, improvements: 239600, total: 334600 },
    tenure_years: 7.2,
    lot: { acres: 0.4, acres_basis: 'calculated acreage in the tax record', land_desc: '100 X 174' },
    building: { yr_constr: 1999, bldg_desc: '2SF2G', dwell: 1, prop_class: '15F', prop_use: '000' },
    land: { in_window: true, character_class: 'Developed', nearest_hotspot: { distance_km: 0.61, mean_change: 0.134 } },
    flood: { status: 'stored', zone: 'X', zone_subtype: null, sfha: false, note: 'Map determination for the parcel centroid.' },
    elevation: { status: 'live', elevation_ft: 12.4, note: 'Ground elevation note.' },
  },
  sections: {
    ownership: { deed_date: '2019-10-17', tenure_years: 7.2 },
    taxes: { assessment: { land: 95000, improvements: 239600, total: 334600 } },
    building: { yr_constr: 1999, bldg_desc: '2SF2G', dwell: 1, prop_class: '15F' },
    land: { in_window: true, character_class: 'Developed', nearest_hotspot: { distance_km: 0.61, mean_change: 0.134 } },
    flood: { status: 'stored', zone: 'X', zone_subtype: null, sfha: false, note: 'Map determination for the parcel centroid.' },
    elevation: { status: 'live', elevation_ft: 12.4, note: 'Ground elevation note.' },
    nearby_sales: {
      label: 'Verified comparable sales \u2014 the set, not a valuation',
      note: 'Arm\u2019s-length sales recorded in the same MOD-IV extract, nearest first.',
      sales: [
        { pin: '0504_94_9', address: '127 COUNTY RD', town: 'DENNIS TWP', prop_class: '2', price: 310000, date: '2021-06-04', distance_m: 88 },
      ],
    },
  },
  registry: { line: 'Registry check \u2014 check at the official registry.', official_url: 'https://www.njsp.org/sex-offender-registry/', labels: [] },
  event_history: { label: 'No storm/fire events keyed to this parcel in the sources built to date.' },
  still_needed: 'Still needed from licensed professionals / official searches: owner name + deed reference (County Clerk).',
  sources: 'Sources: NJ MOD-IV composite via NJOGIS (local extract, 17 fields).',
};

test('the report renders the same sections the standalone page shows', () => {
  const html = propertyReportHtml(SAMPLE_REPORT);
  for (const needle of [
    'DENNIS TWP',
    'Block 94',
    'PIN 0504_94_6',
    'At a glance',
    '$245,000',
    'Zone X',
    '12.4 ft',
    '0.4 acres',
    '127 COUNTY RD',
    '$310,000',
    'Last sale',
    'Assessment &amp; tax',
    'Building',
    'Flood &amp; elevation',
    'Event history',
    'Still needed',
    'Registry check',
    '/property?pin=0504_94_6',
  ]) {
    assert.ok(html.includes(needle), `missing ${needle}`);
  }
});

test('the report escapes record text instead of injecting it', () => {
  const html = propertyReportHtml({
    ...SAMPLE_REPORT,
    town: '<script>alert(1)</script>',
  });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('search results render open-report buttons carrying the pin', () => {
  const html = propertySearchResultsHtml(
    {
      ok: true,
      results: [
        {
          pin: '0504_94_6',
          address: '130 COUNTY RD',
          town: 'DENNIS TWP',
          prop_class: '15F',
        },
      ],
    },
    'county',
  );
  assert.ok(html.includes('data-act="property-open"'));
  assert.ok(html.includes('data-pin="0504_94_6"'));
  assert.ok(html.includes('130 COUNTY RD'));
});

test('search renders the honest states: no match and store unavailable', () => {
  assert.match(
    propertySearchResultsHtml({ ok: true, results: [] }, 'zzz'),
    /No parcel matches/,
  );
  assert.match(
    propertySearchResultsHtml({ ok: false, note: 'store not built' }, 'x'),
    /store not built/,
  );
});

test('the fetch wrappers hit the proxied sidecar endpoints', async () => {
  const urls = [];
  const fakeFetch = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ ok: true, results: [] }) };
  };
  await searchPropertyReports('130 county rd', fakeFetch);
  await fetchPropertyReport('0504_94_6', fakeFetch);
  await fetchParcelAtPoint(39.174, -74.8121, fakeFetch);
  assert.deepEqual(urls, [
    '/api/property/search?q=130%20county%20rd',
    '/api/property/report?pin=0504_94_6',
    '/api/property/at?lat=39.174&lon=-74.8121',
  ]);
});

test('the fetch wrappers throw on HTTP errors so the tab can say so', async () => {
  const failing = async () => ({
    ok: false,
    status: 404,
    json: async () => ({}),
  });
  await assert.rejects(() => fetchPropertyReport('nope', failing), /404/);
});

test('a map click becomes a lookup only when armed, on bare ground, at a real point', () => {
  assert.deepEqual(
    propertyPickTarget({ armed: true, surface: true, lat: 39.17, lon: -74.81 }),
    { lat: 39.17, lon: -74.81 },
  );
  assert.equal(
    propertyPickTarget({
      armed: false,
      surface: true,
      lat: 39.17,
      lon: -74.81,
    }),
    null,
  );
  assert.equal(
    propertyPickTarget({
      armed: true,
      surface: false,
      lat: 39.17,
      lon: -74.81,
    }),
    null,
    'an entity click belongs to the details panel',
  );
  assert.equal(
    propertyPickTarget({
      armed: true,
      surface: true,
      lat: undefined,
      lon: -74.81,
    }),
    null,
  );
});

test('the pick notices are honest about hits, misses and failures', () => {
  const hit = propertyPickNoticeHtml({
    ok: true,
    found: true,
    distance_m: 42.5,
    radius_m: 250,
    parcel: { address: '130 COUNTY RD', town: 'DENNIS TWP' },
  });
  assert.match(hit, /130 COUNTY RD/);
  assert.match(hit, /42\.5 m away/);
  assert.match(hit, /centroids, not boundaries/);
  assert.match(
    propertyPickNoticeHtml({ ok: true, found: false, radius_m: 250 }),
    /No parcel within 250 m/,
  );
  assert.match(propertyPickNoticeHtml(null), /could not be checked/);
});

test('a queued report renders into the tab on open (the map-pick landing)', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/api\/property\/report\?pin=0504_94_6/);
    return { ok: true, json: async () => SAMPLE_REPORT };
  };
  try {
    queuePropertyReport('0504_94_6');
    const body = {
      innerHTML: '',
      isConnected: true,
      querySelector(sel) {
        if (sel.includes('property-search')) return null;
        return { innerHTML: '', dataset: {} };
      },
    };
    // Minimal body: the renderer queries three regions; emulate them.
    const regions = {
      results: { innerHTML: '', dataset: {} },
      report: { innerHTML: '', dataset: {} },
      notice: { innerHTML: '', dataset: {} },
    };
    body.querySelector = (sel) => {
      if (sel.includes('property-results')) return regions.results;
      if (sel.includes('property-report')) return regions.report;
      if (sel.includes('property-notice')) return regions.notice;
      return null;
    };
    renderPropertyTab(body, 1, () => true);
    // Let the queued report's fetch resolve.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(regions.report.innerHTML, /130 COUNTY RD/);
    assert.match(regions.report.innerHTML, /At a glance/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('search results carry the parcel position for the map pin', () => {
  const html = propertySearchResultsHtml(
    {
      ok: true,
      results: [
        {
          pin: '0505_496.29_13',
          address: '8 MERGANSER COURT',
          town: 'LOWER TWP',
          prop_class: '2',
          lat: 38.977,
          lon: -74.958,
        },
        {
          pin: '0506_12_1',
          address: '4 MOORE RD',
          town: 'MIDDLE TWP',
          prop_class: '15C',
        },
      ],
    },
    'merganser',
  );
  assert.match(html, /data-lat="38\.977" data-lon="-74\.958"/);
  assert.equal((html.match(/data-lat=/g) || []).length, 1);
});

test('the focus target reads stubs and reports, and refuses non-positions', () => {
  assert.deepEqual(
    propertyFocusTarget({ lat: 38.977, lon: -74.958, address: '8 MERGANSER COURT' }),
    { lat: 38.977, lon: -74.958, label: '8 MERGANSER COURT' },
  );
  assert.deepEqual(
    propertyFocusTarget({
      centroid: { lat: 39.0826, lon: -74.8235 },
      address: '4 MOORE RD',
    }),
    { lat: 39.0826, lon: -74.8235, label: '4 MOORE RD' },
  );
  assert.equal(propertyFocusTarget({}), null);
  assert.equal(propertyFocusTarget({ lat: 'x', lon: -74.9 }), null);
  assert.equal(propertyFocusTarget(null), null);
});

test('focus requests reach the registered map handler with the fly choice', () => {
  const seen = [];
  setPropertyFocusHandler((target, opts) => seen.push([target, opts]));
  try {
    const t = focusPropertyParcel({ lat: 38.977, lon: -74.958, address: '8 MERGANSER COURT' });
    assert.equal(t.label, '8 MERGANSER COURT');
    focusPropertyParcel({ lat: 39.0826, lon: -74.8235 }, { fly: false });
    assert.equal(focusPropertyParcel({}), null);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0][1], { fly: true });
    assert.deepEqual(seen[1][1], { fly: false });
  } finally {
    setPropertyFocusHandler(null);
  }
});
