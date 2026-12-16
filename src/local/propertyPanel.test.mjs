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
  pin: '0504_94_6',
  address: '130 COUNTY RD',
  town: 'DENNIS TWP',
  block: 94,
  lot: '6',
  property_class: '15F',
  headline: {
    last_sale_price: 245000,
    last_sale_date: '2019-10-17',
    assessed_value: 334600,
    annual_tax: 0,
    tax_note: 'Class 15F exempt',
    living_area_sqft: 3024,
    lot_acres: 0.4,
    flood_zone: 'X',
    ground_elevation_ft: 12.4,
  },
  last_sale: { price: 245000, date: '2019-10-17', sales_code: 'Z' },
  assessment: { land: 95000, improvement: 239600, net: 334600 },
  building: { year_built: 1999, living_area_sqft: 3024 },
  land: { calc_acres: 0.4 },
  flood_and_elevation: { fema_zone: 'X', ground_elevation_ft: 12.4 },
  ownership: { owner_name: null },
  event_history: [{ date: '2019-10-17', event: 'Sale recorded', detail: '' }],
  data_gaps: ['Owner name is not in the public extract.'],
  registry_check: { board_of_taxation_verified: true },
  sources: [{ name: 'NJOGIS Parcels & MOD-IV Composite' }],
};

test('the report renders the same sections the standalone page shows', () => {
  const html = propertyReportHtml(SAMPLE_REPORT);
  for (const needle of [
    'DENNIS TWP',
    'Block 94',
    'PIN 0504_94_6',
    'At a glance',
    '$245,000',
    '3,024 sq ft',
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
