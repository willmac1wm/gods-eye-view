import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  PROPERTY_DISCLAIMER,
  STILL_NEEDED_HEADING,
  createPropertyPageHandler,
  renderEnrichmentCardHtml,
  renderEstimatesPanelHtml,
  renderPropertyHtml,
  renderPropertyJs,
  renderPropertyReportMarkup,
} from './propertyPage.js';
import {
  PROPERTY_UNLOCK_COOKIE_NAME,
  PROPERTY_UNLOCK_PRICE_CENTS,
  buildUnlockSetCookieHeader,
  createStripeCheckoutSession,
  redactReportEnrichment,
  signUnlockToken,
  verifyPaidCheckoutSession,
  verifyUnlockToken,
} from './propertyPaywall.js';
import { BROWSER_CSP } from '../../../build/vite.js';

const TEST_STRIPE_KEY = 'sk_test_fake_unit_test_key_only';
const TEST_UNLOCK_SECRET = 'test-unlock-hmac-secret-at-least-32-chars!!';
const CONFIGURED_ENV = Object.freeze({
  STRIPE_SECRET_KEY: TEST_STRIPE_KEY,
  GEV_PROPERTY_UNLOCK_SECRET: TEST_UNLOCK_SECRET,
});

function makeFixtureReport({
  pin = '0504_94_6',
  enrichmentAvailable = true,
  includeTaxBilled = false,
  omitMailingAddress = false,
} = {}) {
  const enrichment = enrichmentAvailable
    ? {
        status: 'cached',
        available: true,
        source: 'Cape May County PRESS',
        source_url: 'https://press.capemaycountynj.gov/PRODPRESS/index.aspx',
        fetched_at: '2026-12-21T15:00:00Z',
        fetched_date: '2026-12-21',
        cached: true,
        fields: {
          owner_name: { value: 'MACOMBER WILLIAM & KERRI', available: true },
          mailing_address: omitMailingAddress
            ? { value: null, available: false }
            : { value: 'PO BOX 412, DENNISVILLE NJ 08214', available: true },
          property_location: { value: '130 COUNTY RD', available: true },
          living_area_sqft: { value: 3024, available: true },
          year_built: { value: 1987, available: true },
          lot_acres: { value: 0.4, available: true },
          lot_desc: { value: '100 X 174', available: true },
          building_desc: { value: '2SF2G', available: true },
          property_class: { value: '2', available: true },
          zone: { value: 'R-2', available: true },
          ...(includeTaxBilled
            ? { tax_billed: { value: 7412.5, available: true } }
            : { tax_billed: { value: null, available: false } }),
          assessment: {
            value: {
              year: 2026,
              land: 95000,
              improvements: 239600,
              total: 334600,
              assessed: 334600,
              exemption: null,
              history: [
                {
                  year: 2026,
                  owner_info: 'MACOMBER WILLIAM & KERRI',
                  land: 95000,
                  improvements: 239600,
                  total: 334600,
                  assessed: 334600,
                },
              ],
            },
            available: true,
          },
          deeds: {
            value: [
              {
                book: '3882',
                page: '596',
                instrument_number: '2019044123',
                type: 'DEED',
                sale_date: '2019-10-17',
                recorded_date: '2019-10-22',
                price: 245000,
                grantor: 'GASS ROBERT & LINDA',
                grantee: 'MACOMBER WILLIAM & KERRI',
              },
            ],
            available: true,
          },
        },
        note: 'Enriched from Cape May County PRESS (fetched 2026-12-21).',
      }
    : {
        status: 'not_found',
        available: false,
        source: 'Cape May County PRESS',
        source_url: 'https://press.capemaycountynj.gov/PRODPRESS/index.aspx',
        fetched_at: '2026-12-21T15:00:00Z',
        fetched_date: '2026-12-21',
        cached: false,
        reason: 'No matching property record found in PRESS',
        label:
          'Cape May County PRESS enrichment: parcel not found in PRESS — no supplemental fields are asserted here.',
        fields: {
          owner_name: { value: null, available: false },
          mailing_address: { value: null, available: false },
          living_area_sqft: { value: null, available: false },
          year_built: { value: null, available: false },
          assessment: { value: null, available: false },
          deeds: { value: null, available: false },
        },
      };

  return {
    ok: true,
    pin,
    address: '130 COUNTY RD',
    town: 'DENNIS TWP',
    county: 'CAPE MAY',
    block_lot: { mun_code: '0504', block: '94', lot: '6' },
    centroid: { lat: 39.1739, lon: -74.812 },
    disclaimer: PROPERTY_DISCLAIMER,
    headline: {
      last_sale: {
        price: 245000,
        date: '2019-10-17',
        sales_code: '',
        code_note: null,
        nominal: false,
      },
      assessment: { land: 95000, improvements: 239600, total: 334600 },
      tenure_years: 7.2,
      lot: {
        acres: 0.4,
        acres_basis: 'calculated acreage in the tax record',
        land_desc: '100 X 174',
      },
      building: {
        yr_constr: null,
        bldg_desc: '2SF2G',
        dwell: 1,
        prop_class: '2',
        prop_use: '000',
      },
      land: { in_window: true, character_class: 'Developed' },
      flood: { status: 'stored', zone: 'X', sfha: false },
      elevation: { status: 'live', elevation_ft: 12.4 },
    },
    enrichment,
    sections: {
      ownership: { deed_date: '2019-10-17', tenure_years: 7.2 },
      taxes: {
        assessment: { land: 95000, improvements: 239600, total: 334600 },
      },
      building: {
        yr_constr: null,
        bldg_desc: '2SF2G',
        dwell: 1,
        prop_class: '2',
      },
      land: { in_window: true, character_class: 'Developed' },
      flood: { status: 'stored', zone: 'X', sfha: false },
      elevation: { status: 'live', elevation_ft: 12.4 },
      enrichment,
      local_records: 'Zoning, permits, violations/liens are not in free feeds.',
      nearby_sales: { label: 'Nearby sales', note: '', sales: [] },
    },
    registry: {
      line: 'Registry check — check at the official registry.',
      official_url: 'https://www.njsp.org/sex-offender-registry/',
      labels: ['Absence from the registry is not a guarantee of safety.'],
    },
    event_history: { label: 'No storm/fire events keyed to this parcel.' },
    still_needed: 'Official searches needed at closing.',
    sources: 'Sources: NJ MOD-IV composite via NJOGIS; Cape May County PRESS.',
  };
}

function req(url, { method = 'GET', headers = {}, body = '' } = {}) {
  const stream = Readable.from(body ? [Buffer.from(body)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = { host: 'capemaydispatch.com', ...headers };
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function res() {
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body = chunk ? String(chunk) : '';
      this.writableEnded = true;
    },
  };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(payload),
  };
}

function extractCookiePair(setCookieHeader) {
  return String(setCookieHeader || '').split(';')[0];
}

// --- Existing baseline page contract tests --------------------------------

test('GET /property serves the light page: search, disclaimer, print path, no globe', async () => {
  const handle = createPropertyPageHandler({ env: {} });
  const r = res();
  assert.equal(await handle(req('/property'), r), true);
  assert.equal(r.status, 200);
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);
  assert.ok(r.body.includes(PROPERTY_DISCLAIMER));
  assert.ok(r.body.includes('not a title commitment'));
  assert.ok(r.body.includes('id="q"') && r.body.includes('id="go"'));
  assert.ok(r.body.includes('Print'));
  assert.match(r.body, /@media print/);
  assert.ok(
    !/cesium/i.test(r.body),
    'no Cesium / globe imports on the light page',
  );
  assert.ok(!/<script(?![^>]*src=)/i.test(r.body), 'no inline script (CSP)');
  assert.ok(r.body.includes('/property/app.js'));
  assert.ok(renderPropertyHtml().includes(STILL_NEEDED_HEADING) === false);
});

test('GET /property/app.js serves the client that calls the proxy endpoints', async () => {
  const handle = createPropertyPageHandler({ env: {} });
  const r = res();
  assert.equal(await handle(req('/property/app.js'), r), true);
  assert.equal(r.status, 200);
  assert.match(r.headers['Content-Type'], /javascript/);
  assert.ok(r.body.includes('/api/property/search?q='));
  assert.ok(r.body.includes('/api/property/report?pin='));
  assert.ok(r.body.includes('/api/property/checkout'));
  assert.ok(r.body.includes(STILL_NEEDED_HEADING));
  assert.ok(renderPropertyJs().includes('Registry check'));
});

test('client renders nominal sales and stored flood zones honestly', async () => {
  const js = renderPropertyJs();
  // A $0/$1 nominal transfer must not headline as a market price.
  assert.ok(js.includes('Nominal transfer'));
  assert.ok(js.includes('h.last_sale.nominal'));
  // Flood zones baked into the store (status "stored") render as zones,
  // not as the unavailable label.
  assert.ok(js.includes("h.flood.status === 'stored'"));
});

test('other paths pass through and POST /property is 405', async () => {
  const handle = createPropertyPageHandler({ env: {} });
  assert.equal(await handle(req('/submit'), res()), false);
  const r = res();
  assert.equal(await handle(req('/property', { method: 'POST' }), r), true);
  assert.equal(r.status, 405);
});

// --- Stage 2 paywall: (a) locked HTML & JSON withhold ALL values ----------

test('(a) locked SSR HTML contains NONE of the PRESS enrichment values while showing labels, blur placeholders, and $4.99 unlock affordance', async () => {
  const fixture = makeFixtureReport({ includeTaxBilled: true });
  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
    stripeFetch: async () => {
      throw new Error('Stripe must not be called on page load');
    },
  });

  const r = res();
  assert.equal(await handle(req('/property?pin=0504_94_6'), r), true);
  assert.equal(r.status, 200);
  assert.equal(r.headers['Cache-Control'], 'private, no-store');
  assert.equal(r.headers['Content-Security-Policy'], BROWSER_CSP);

  // HARD SECURITY ASSERTIONS: zero real PRESS enrichment values in served HTML.
  const secretValues = [
    'MACOMBER',
    'WILLIAM & KERRI',
    'PO BOX 412',
    'DENNISVILLE',
    '08214',
    '3,024',
    '3024',
    '1987',
    '3882',
    '596',
    '2019044123',
    '2019-10-22',
    'GASS ROBERT',
    'LINDA',
    '7,412.50',
    '7412.5',
    'R-2',
  ];
  for (const needle of secretValues) {
    assert.ok(
      !r.body.includes(needle),
      `locked HTML leaked enrichment value: ${needle}`,
    );
  }

  // Labels, blur placeholders, and $4.99 unlock action ARE present.
  for (const label of [
    'County public records (PRESS)',
    'Owner of record',
    'Mailing address',
    'Living area',
    'Year built',
    'Tax billed',
    'Deed references',
    'Book / Page',
    'Grantor',
    'Grantee',
    'locked-blur',
    'Unlock full report — $4.99',
    'action="/property/checkout"',
  ]) {
    assert.ok(
      r.body.includes(label),
      `locked HTML missing expected UI: ${label}`,
    );
  }
  // No email gate / account creation form added by us.
  assert.doesNotMatch(r.body, /type="email"/i);
  assert.doesNotMatch(r.body, /create an account/i);
});

test('(a) locked /api/property/report JSON contains NONE of the PRESS enrichment values anywhere in the payload', async () => {
  const fixture = makeFixtureReport({ includeTaxBilled: true });
  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
  });

  const r = res();
  assert.equal(
    await handle(req('/api/property/report?pin=0504_94_6'), r),
    true,
  );
  assert.equal(r.status, 200);
  assert.equal(r.headers['Cache-Control'], 'private, no-store');

  for (const needle of [
    'MACOMBER',
    'PO BOX 412',
    '3024',
    '1987',
    '3882',
    '596',
    '2019044123',
    'GASS ROBERT',
    '7412.5',
    'R-2',
  ]) {
    assert.ok(
      !r.body.includes(needle),
      `locked JSON leaked enrichment value: ${needle}`,
    );
  }

  const parsed = JSON.parse(r.body);
  assert.equal(parsed.paywall.state, 'locked');
  assert.equal(parsed.paywall.locked, true);
  assert.equal(parsed.paywall.unlocked, false);
  assert.equal(parsed.paywall.checkoutAvailable, true);
  assert.equal(parsed.paywall.priceCents, 499);
  assert.equal(parsed.enrichment.locked, true);
  assert.equal(parsed.enrichment.fields.owner_name.available, true);
  assert.equal(parsed.enrichment.fields.owner_name.value, null);
  assert.equal(parsed.sections.enrichment.locked, true);
  assert.equal(parsed.sections.enrichment.fields.owner_name.value, null);
  assert.equal(parsed.sections.enrichment.fields.deeds.value, null);
  assert.equal(parsed.sections.enrichment.fields.deeds.count, 1);
});

test('unavailable PRESS fields stay honestly marked unavailable and are NEVER blurred as if they existed', () => {
  const fixture = makeFixtureReport({
    includeTaxBilled: false,
    omitMailingAddress: true,
  });
  const html = renderPropertyReportMarkup(fixture, {
    unlocked: false,
    env: CONFIGURED_ENV,
  });

  // Owner of record IS available -> blurred.
  assert.match(html, /<dt>Owner of record<\/dt><dd><span class="locked-blur"/);
  // Mailing address was NOT returned by PRESS -> unavailable, NOT blurred.
  assert.match(
    html,
    /<dt>Mailing address<\/dt><dd><span class="field-unavailable">Unavailable in PRESS<\/span><\/dd>/,
  );
  // Tax billed was NOT returned by PRESS -> unavailable, NOT blurred.
  assert.match(
    html,
    /<dt>Tax billed<\/dt><dd><span class="field-unavailable">Not returned by PRESS/,
  );
});

// --- Stage 2 paywall: (b) valid signed cookie unlocks the PIN -------------

test('(b) valid signed cookie for the requested PIN unlocks real PRESS values in both HTML and JSON', async () => {
  const fixture = makeFixtureReport({ includeTaxBilled: true });
  const setCookie = buildUnlockSetCookieHeader(['0504_94_6'], {
    env: CONFIGURED_ENV,
  });
  assert.ok(setCookie);
  const cookieHeader = extractCookiePair(setCookie);

  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
  });

  // SSR HTML
  const htmlRes = res();
  assert.equal(
    await handle(
      req('/property?pin=0504_94_6', { headers: { cookie: cookieHeader } }),
      htmlRes,
    ),
    true,
  );
  assert.equal(htmlRes.status, 200);
  assert.ok(htmlRes.body.includes('data-enrichment-state="unlocked"'));
  for (const value of [
    'MACOMBER WILLIAM &amp; KERRI',
    'PO BOX 412, DENNISVILLE NJ 08214',
    '3,024 sq ft',
    '1987',
    '$7,412.50',
    'Book 3882, Page 596',
    '2019044123',
    '2019-10-17',
    '2019-10-22',
    '$245,000',
    'GASS ROBERT &amp; LINDA',
  ]) {
    assert.ok(
      htmlRes.body.includes(value),
      `unlocked HTML missing enrichment value: ${value}`,
    );
  }
  assert.ok(!htmlRes.body.includes('data-paywall="locked"'));

  // API JSON
  const jsonRes = res();
  assert.equal(
    await handle(
      req('/api/property/report?pin=0504_94_6', {
        headers: { cookie: cookieHeader },
      }),
      jsonRes,
    ),
    true,
  );
  const parsed = JSON.parse(jsonRes.body);
  assert.equal(parsed.paywall.state, 'unlocked');
  assert.equal(parsed.paywall.unlocked, true);
  assert.equal(
    parsed.enrichment.fields.owner_name.value,
    'MACOMBER WILLIAM & KERRI',
  );
  assert.equal(parsed.enrichment.fields.living_area_sqft.value, 3024);
  assert.equal(parsed.enrichment.fields.deeds.value[0].book, '3882');
  assert.equal(parsed.enrichment.fields.deeds.value[0].page, '596');
});

// --- Stage 2 paywall: (c) cookie signed for a DIFFERENT PIN fails ---------

test('(c) cookie signed for a DIFFERENT PIN does NOT unlock this parcel', async () => {
  const fixture = makeFixtureReport({ pin: '0504_94_6' });
  const otherPinCookie = extractCookiePair(
    buildUnlockSetCookieHeader(['0508_100_1'], { env: CONFIGURED_ENV }),
  );

  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
  });

  const r = res();
  assert.equal(
    await handle(
      req('/property?pin=0504_94_6', { headers: { cookie: otherPinCookie } }),
      r,
    ),
    true,
  );
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('data-enrichment-state="locked"'));
  assert.ok(!r.body.includes('MACOMBER'));
  assert.ok(!r.body.includes('3882'));
  assert.ok(!r.body.includes('3,024'));
  assert.ok(!r.body.includes('GASS ROBERT'));
});

// --- Stage 2 paywall: (d) tampered cookie signature fails -----------------

test('(d) tampered cookie signature or payload does NOT unlock', async () => {
  const fixture = makeFixtureReport({ pin: '0504_94_6' });
  const validToken = signUnlockToken(['0504_94_6'], { env: CONFIGURED_ENV });
  assert.ok(validToken);
  const [body, sig] = validToken.split('.');

  // 1. Flip a character in the HMAC signature.
  const badSigChar = sig[0] === 'A' ? 'B' : 'A';
  const tamperedSigToken = `${body}.${badSigChar}${sig.slice(1)}`;
  assert.equal(
    verifyUnlockToken(tamperedSigToken, { env: CONFIGURED_ENV }),
    null,
  );

  // 2. Forge a payload with another PIN while keeping original signature.
  const forgedBody = Buffer.from(
    JSON.stringify({
      v: 1,
      pins: ['0504_94_6', '0508_999_9'],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  ).toString('base64url');
  const forgedToken = `${forgedBody}.${sig}`;
  assert.equal(verifyUnlockToken(forgedToken, { env: CONFIGURED_ENV }), null);

  // 3. Token signed with a different secret is rejected.
  const wrongSecretToken = signUnlockToken(['0504_94_6'], {
    secret: 'different-secret-value-not-matching',
  });
  assert.equal(
    verifyUnlockToken(wrongSecretToken, { env: CONFIGURED_ENV }),
    null,
  );

  // 4. Expired token is rejected.
  const expiredToken = signUnlockToken(['0504_94_6'], {
    env: CONFIGURED_ENV,
    now: () => 1_700_000_000_000,
    maxAgeSec: 60,
  });
  assert.equal(
    verifyUnlockToken(expiredToken, {
      env: CONFIGURED_ENV,
      now: () => 1_700_000_120_000,
    }),
    null,
  );

  // 5. End-to-end HTTP check with tampered cookie on /property?pin=...
  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
  });
  const r = res();
  assert.equal(
    await handle(
      req('/property?pin=0504_94_6', {
        headers: {
          cookie: `${PROPERTY_UNLOCK_COOKIE_NAME}=${encodeURIComponent(tamperedSigToken)}`,
        },
      }),
      r,
    ),
    true,
  );
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('data-enrichment-state="locked"'));
  assert.ok(!r.body.includes('MACOMBER'));
  assert.ok(!r.body.includes('3882'));
  assert.ok(!r.body.includes('3024'));
});

// --- Stage 2 paywall: (e) unconfigured Stripe / unlock secret -------------

test('(e) unconfigured Stripe or missing unlock secret shows honest unavailable-checkout note, disabled button, and no checkout URL', async () => {
  const fixture = makeFixtureReport({ pin: '0504_94_6' });

  for (const envCase of [
    {},
    { STRIPE_SECRET_KEY: TEST_STRIPE_KEY }, // missing unlock secret
    { GEV_PROPERTY_UNLOCK_SECRET: TEST_UNLOCK_SECRET }, // missing Stripe key
  ]) {
    const handle = createPropertyPageHandler({
      env: envCase,
      sidecarFetch: async () => jsonResponse(fixture),
      stripeFetch: async () => {
        throw new Error('Stripe must not be called when unconfigured');
      },
    });

    const pageRes = res();
    assert.equal(await handle(req('/property?pin=0504_94_6'), pageRes), true);
    assert.equal(pageRes.status, 200);
    assert.ok(pageRes.body.includes('data-paywall="unconfigured"'));
    assert.match(pageRes.body, /checkout is not available yet/i);
    assert.match(
      pageRes.body,
      /<button[^>]*disabled[^>]*>Unlock full report — \$4\.99<\/button>/,
    );
    assert.ok(!pageRes.body.includes('action="/property/checkout"'));
    assert.ok(!pageRes.body.includes('checkout.stripe.com'));
    // Still withholds all real enrichment values!
    assert.ok(!pageRes.body.includes('MACOMBER'));
    assert.ok(!pageRes.body.includes('3882'));

    // POST /api/property/checkout fails honestly with 503 and no URL.
    const postRes = res();
    assert.equal(
      await handle(
        req('/api/property/checkout', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pin: '0504_94_6' }),
        }),
        postRes,
      ),
      true,
    );
    assert.equal(postRes.status, 503);
    const body = JSON.parse(postRes.body);
    assert.equal(body.ok, false);
    assert.equal(body.configured, false);
    assert.equal(body.url, undefined);
    assert.match(body.note, /checkout is not available yet/i);
  }
});

// --- Stage 2 paywall: parcels without PRESS enrichment --------------------

test('parcels where enrichment.available is false render Stage 1 honest unavailable line with no blur and no unlock offer', async () => {
  const fixture = makeFixtureReport({
    pin: '0504_94_6',
    enrichmentAvailable: false,
  });
  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
    stripeFetch: async () => {
      throw new Error(
        'Stripe must not be called when enrichment is unavailable',
      );
    },
  });

  const pageRes = res();
  assert.equal(await handle(req('/property?pin=0504_94_6'), pageRes), true);
  assert.equal(pageRes.status, 200);
  assert.ok(pageRes.body.includes('data-enrichment-state="unavailable"'));
  assert.ok(pageRes.body.includes('parcel not found in PRESS'));
  assert.ok(!pageRes.body.includes('class="locked-blur"'));
  assert.ok(!pageRes.body.includes('$4.99'));
  assert.ok(!pageRes.body.includes('action="/property/checkout"'));

  // POST checkout refuses to charge when there is no enrichment data.
  const postRes = res();
  assert.equal(
    await handle(
      req('/api/property/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: '0504_94_6' }),
      }),
      postRes,
    ),
    true,
  );
  assert.equal(postRes.status, 409);
  assert.equal(JSON.parse(postRes.body).error, 'enrichment_unavailable');
});

// --- Stage 2 paywall: Stripe Checkout creation & success verification -----

test('POST /api/property/checkout creates a $4.99 Stripe Checkout Session via direct REST POST with PIN metadata and no email/account gate', async () => {
  const fixture = makeFixtureReport({ pin: '0504_94_6' });
  const stripeCalls = [];

  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
    stripeFetch: async (url, init) => {
      stripeCalls.push({ url, init });
      return jsonResponse({
        id: 'cs_test_a1b2c3d4e5f6',
        url: 'https://checkout.stripe.com/c/pay/cs_test_a1b2c3d4e5f6',
      });
    },
  });

  const r = res();
  assert.equal(
    await handle(
      req('/api/property/checkout', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ pin: '0504_94_6' }),
      }),
      r,
    ),
    true,
  );
  assert.equal(r.status, 200);
  const payload = JSON.parse(r.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.sessionId, 'cs_test_a1b2c3d4e5f6');
  assert.equal(
    payload.url,
    'https://checkout.stripe.com/c/pay/cs_test_a1b2c3d4e5f6',
  );

  assert.equal(stripeCalls.length, 1);
  assert.equal(
    stripeCalls[0].url,
    'https://api.stripe.com/v1/checkout/sessions',
  );
  assert.equal(stripeCalls[0].init.method, 'POST');
  assert.equal(
    stripeCalls[0].init.headers.Authorization,
    `Bearer ${TEST_STRIPE_KEY}`,
  );
  assert.equal(
    stripeCalls[0].init.headers['Content-Type'],
    'application/x-www-form-urlencoded',
  );

  const form = new URLSearchParams(stripeCalls[0].init.body);
  assert.equal(form.get('mode'), 'payment');
  assert.equal(form.get('line_items[0][price_data][currency]'), 'usd');
  assert.equal(
    form.get('line_items[0][price_data][unit_amount]'),
    String(PROPERTY_UNLOCK_PRICE_CENTS),
  );
  assert.equal(form.get('line_items[0][quantity]'), '1');
  assert.match(
    form.get('line_items[0][price_data][product_data][name]'),
    /Property File.*0504_94_6/,
  );
  assert.equal(form.get('metadata[pin]'), '0504_94_6');
  assert.equal(
    form.get('success_url'),
    'https://capemaydispatch.com/property?pin=0504_94_6&session_id={CHECKOUT_SESSION_ID}',
  );
  assert.equal(
    form.get('cancel_url'),
    'https://capemaydispatch.com/property?pin=0504_94_6&checkout=cancelled',
  );
  // Standing payment rule: no email or account gate added by us.
  assert.equal(form.get('customer_email'), null);
  assert.equal(form.get('customer_creation'), null);
});

test('success return verifies Stripe session server-side, sets HttpOnly signed cookie preserving existing unlocked PINs, and rejects unpaid or mismatched sessions', async () => {
  const fixture = makeFixtureReport({ pin: '0504_94_6' });
  const priorCookie = extractCookiePair(
    buildUnlockSetCookieHeader(['0501_12_3'], { env: CONFIGURED_ENV }),
  );
  const lookedUpUrls = [];

  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    sidecarFetch: async () => jsonResponse(fixture),
    stripeFetch: async (url) => {
      lookedUpUrls.push(url);
      if (url.endsWith('cs_test_paid_match')) {
        return jsonResponse({
          id: 'cs_test_paid_match',
          mode: 'payment',
          payment_status: 'paid',
          currency: 'usd',
          amount_total: 499,
          metadata: { pin: '0504_94_6' },
        });
      }
      if (url.endsWith('cs_test_unpaid_one')) {
        return jsonResponse({
          id: 'cs_test_unpaid_one',
          mode: 'payment',
          payment_status: 'unpaid',
          currency: 'usd',
          amount_total: 499,
          metadata: { pin: '0504_94_6' },
        });
      }
      return jsonResponse({
        id: 'cs_test_wrong_pin',
        mode: 'payment',
        payment_status: 'paid',
        currency: 'usd',
        amount_total: 499,
        metadata: { pin: '0508_100_1' },
      });
    },
  });

  // 1. Paid + matching metadata.pin -> 303 redirect + Set-Cookie with BOTH prior + new PIN.
  const okRes = res();
  assert.equal(
    await handle(
      req('/property?pin=0504_94_6&session_id=cs_test_paid_match', {
        headers: {
          cookie: priorCookie,
          'x-forwarded-proto': 'https',
        },
      }),
      okRes,
    ),
    true,
  );
  assert.equal(okRes.status, 303);
  assert.equal(okRes.headers.Location, '/property?pin=0504_94_6&unlocked=1');
  const setCookie = okRes.headers['Set-Cookie'];
  assert.ok(setCookie);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  const token = decodeURIComponent(
    extractCookiePair(setCookie).split('=').slice(1).join('='),
  );
  const verified = verifyUnlockToken(token, { env: CONFIGURED_ENV });
  assert.ok(verified);
  assert.equal(verified.pins.has('0501_12_3'), true);
  assert.equal(verified.pins.has('0504_94_6'), true);

  // Follow the redirect with the issued cookie -> unlocked HTML renders values.
  const unlockedRes = res();
  assert.equal(
    await handle(
      req(okRes.headers.Location, {
        headers: { cookie: extractCookiePair(setCookie) },
      }),
      unlockedRes,
    ),
    true,
  );
  assert.equal(unlockedRes.status, 200);
  assert.ok(unlockedRes.body.includes('MACOMBER WILLIAM &amp; KERRI'));
  assert.ok(unlockedRes.body.includes('Full report unlocked'));

  // 2. Unpaid session -> NO Set-Cookie, locked HTML with zero values.
  const unpaidRes = res();
  assert.equal(
    await handle(
      req('/property?pin=0504_94_6&session_id=cs_test_unpaid_one'),
      unpaidRes,
    ),
    true,
  );
  assert.equal(unpaidRes.status, 200);
  assert.equal(unpaidRes.headers['Set-Cookie'], undefined);
  assert.ok(unpaidRes.body.includes('data-enrichment-state="locked"'));
  assert.ok(!unpaidRes.body.includes('MACOMBER'));

  // 3. Paid session for a DIFFERENT PIN -> NO Set-Cookie, locked HTML with zero values.
  const wrongPinRes = res();
  assert.equal(
    await handle(
      req('/property?pin=0504_94_6&session_id=cs_test_wrong_pin'),
      wrongPinRes,
    ),
    true,
  );
  assert.equal(wrongPinRes.status, 200);
  assert.equal(wrongPinRes.headers['Set-Cookie'], undefined);
  assert.ok(wrongPinRes.body.includes('data-enrichment-state="locked"'));
  assert.ok(!wrongPinRes.body.includes('MACOMBER'));

  // 4. Bare ?unlocked=1 query param without a valid signed cookie NEVER unlocks.
  const bareQueryRes = res();
  assert.equal(
    await handle(req('/property?pin=0504_94_6&unlocked=1'), bareQueryRes),
    true,
  );
  assert.equal(bareQueryRes.status, 200);
  assert.ok(bareQueryRes.body.includes('data-enrichment-state="locked"'));
  assert.ok(!bareQueryRes.body.includes('MACOMBER'));
  assert.ok(!bareQueryRes.body.includes('Full report unlocked'));

  assert.equal(lookedUpUrls.length, 3);
});

test('direct renderEnrichmentCardHtml and redactReportEnrichment defend in depth against unredacted inputs', () => {
  const fixture = makeFixtureReport({ includeTaxBilled: true });
  const lockedHtml = renderEnrichmentCardHtml(fixture.enrichment, {
    pin: fixture.pin,
    unlocked: false,
    checkoutAvailable: true,
  });
  assert.ok(!lockedHtml.includes('MACOMBER'));
  assert.ok(!lockedHtml.includes('3882'));
  assert.ok(!lockedHtml.includes('3024'));
  assert.ok(!lockedHtml.includes('7,412.50'));
  assert.ok(lockedHtml.includes('Unlock full report — $4.99'));

  const redacted = redactReportEnrichment(fixture, {
    unlocked: false,
    env: CONFIGURED_ENV,
  });
  assert.equal(redacted.enrichment.fields.owner_name.value, null);
  assert.equal(redacted.sections.enrichment.fields.owner_name.value, null);
  // Original fixture was not mutated.
  assert.equal(
    fixture.enrichment.fields.owner_name.value,
    'MACOMBER WILLIAM & KERRI',
  );
});

test('verifyPaidCheckoutSession enforces payment_status, currency, amount, and metadata.pin', () => {
  assert.equal(
    verifyPaidCheckoutSession(
      {
        id: 'cs_test_1',
        mode: 'payment',
        payment_status: 'paid',
        currency: 'usd',
        amount_total: 499,
        metadata: { pin: '0504_94_6' },
      },
      '0504_94_6',
    ).ok,
    true,
  );
  assert.equal(
    verifyPaidCheckoutSession(
      {
        payment_status: 'paid',
        currency: 'usd',
        amount_total: 100,
        metadata: { pin: '0504_94_6' },
      },
      '0504_94_6',
    ).reason,
    'underpaid',
  );
  assert.equal(
    verifyPaidCheckoutSession(
      {
        payment_status: 'paid',
        currency: 'eur',
        amount_total: 499,
        metadata: { pin: '0504_94_6' },
      },
      '0504_94_6',
    ).reason,
    'wrong_currency',
  );
});

test('createStripeCheckoutSession rejects missing Stripe key without making any HTTP call', async () => {
  let called = false;
  const result = await createStripeCheckoutSession({
    pin: '0504_94_6',
    successUrl: 'https://capemaydispatch.com/property?pin=0504_94_6',
    cancelUrl: 'https://capemaydispatch.com/property?pin=0504_94_6',
    env: {},
    fetchImpl: async () => {
      called = true;
      return jsonResponse({});
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'stripe_not_configured');
  assert.equal(called, false);
});

// --- Stage 3 estimates panel: SSR HTML, JSON, empty set, small sample, AVM -

const SAMPLE_COMP_SALES = [
  {
    pin: '0504_94_1',
    address: '102 COUNTY RD',
    town: 'DENNIS TWP',
    prop_class: '2',
    price: 260_000,
    date: '2022-04-10',
    distance_m: 110,
  },
  {
    pin: '0504_94_2',
    address: '118 COUNTY RD',
    town: 'DENNIS TWP',
    prop_class: '2',
    price: 340_000,
    date: '2023-08-19',
    distance_m: 240,
  },
  {
    pin: '0504_94_3',
    address: '144 COUNTY RD',
    town: 'DENNIS TWP',
    prop_class: '2',
    price: 390_000,
    date: '2024-03-02',
    distance_m: 410,
  },
  {
    pin: '0504_94_4',
    address: '160 COUNTY RD',
    town: 'DENNIS TWP',
    prop_class: '2',
    price: 510_000,
    date: '2025-07-22',
    distance_m: 690,
  },
];

test('Stage 3 (c): rendered panel HTML contains both figures with names, plain-English formulas, honesty language, and comp listings directly beneath', () => {
  // Prices: [260k, 340k, 390k, 510k] -> median = (340k+390k)/2 = 365k; mean = 1,500k/4 = 375k
  const fixture = makeFixtureReport({ pin: '0504_94_6' });
  fixture.sections.nearby_sales = {
    label: 'Verified comparable sales \u2014 the set, not a valuation',
    note: "Arm's-length sales recorded in the same MOD-IV extract, nearest first; nominal transfers ($100 or less) are excluded. A set of nearby sales is evidence to weigh, not an appraisal of this parcel.",
    radius_m: 1200,
    nominal_price_max: 100,
    sales: SAMPLE_COMP_SALES,
  };

  const html = renderPropertyReportMarkup(fixture, {
    unlocked: false,
    env: CONFIGURED_ENV,
  });

  // Existing label and stance preserved.
  assert.ok(
    html.includes('Verified comparable sales \u2014 the set, not a valuation'),
  );
  // Honesty language covers the whole panel including the new figures.
  assert.match(html, /a statistic of the recorded sales set/i);
  assert.match(html, /not an appraisal or valuation/i);

  // Both figures rendered with their names and computed values.
  assert.ok(html.includes('Median sale price'));
  assert.ok(html.includes('data-estimate-stat="median">$365,000</strong>'));
  assert.ok(html.includes('Average (mean) sale price'));
  assert.ok(html.includes('data-estimate-stat="mean">$375,000</strong>'));

  // Plain-English formulas reflect actual N=4 and radius 1,200 m.
  assert.ok(
    html.includes(
      'Median of the 4 arm&#39;s-length sales within 1,200 m shown below; nominal transfers ($100 or less) excluded.',
    ),
  );
  assert.ok(
    html.includes(
      'Average (mean) of the 4 arm&#39;s-length sales within 1,200 m shown below; nominal transfers ($100 or less) excluded.',
    ),
  );

  // Comp listings sit directly beneath the figures so the math is auditable.
  const figuresEndIdx = html.indexOf('data-estimate-stat="mean"');
  const compListIdx = html.indexOf('class="comp-sales-list"');
  const avmSectionIdx = html.indexOf('data-avm-section="true"');
  assert.ok(figuresEndIdx > 0 && compListIdx > figuresEndIdx);
  assert.ok(avmSectionIdx > compListIdx);
  for (const comp of SAMPLE_COMP_SALES) {
    assert.ok(
      html.includes(comp.address),
      `comp listing missing ${comp.address}`,
    );
  }

  // Default Redfin row appears as labeled unavailable with no fabricated value.
  assert.ok(html.includes('Redfin estimate \u2014 not available'));

  // Stage 2 paywall guarantee remains intact on locked view.
  assert.ok(!html.includes('MACOMBER'));
  assert.ok(!html.includes('3882'));
});

test('Stage 3 (d): empty comp set renders NO figure and an honest insufficient-sales note', () => {
  const html = renderEstimatesPanelHtml({
    label: 'Verified comparable sales \u2014 the set, not a valuation',
    note: '',
    radius_m: 1200,
    nominal_price_max: 100,
    sales: [],
  });

  assert.ok(html.includes('data-estimates-state="empty"'));
  assert.match(html, /Not enough recorded nearby sales within 1,200 m/i);
  assert.ok(!html.includes('data-estimate-stat="median"'));
  assert.ok(!html.includes('data-estimate-stat="mean"'));
  assert.ok(!html.includes('Median sale price'));
  assert.ok(!html.includes('Average (mean) sale price'));
  // Ensure the empty-set callout itself contains no dollar amounts.
  const emptyMatch = html.match(
    /<div class="estimates-empty"[^>]*>([\s\S]*?)<\/div>/,
  );
  assert.ok(emptyMatch, 'expected .estimates-empty block');
  assert.ok(
    !/\$/.test(emptyMatch[1]),
    'empty-set panel block must not contain a dollar figure',
  );
  // Honesty language still covers the panel.
  assert.match(html, /a statistic of the recorded sales set/i);
});

test('Stage 3: 1-2 comp sales render computed figures with a plain small-sample caveat', () => {
  const oneSaleHtml = renderEstimatesPanelHtml({
    label: 'Verified comparable sales \u2014 the set, not a valuation',
    radius_m: 1200,
    nominal_price_max: 100,
    sales: [SAMPLE_COMP_SALES[0]],
  });
  assert.ok(oneSaleHtml.includes('data-estimates-state="small-sample"'));
  assert.ok(
    oneSaleHtml.includes('data-estimate-stat="median">$260,000</strong>'),
  );
  assert.ok(
    oneSaleHtml.includes('data-estimate-stat="mean">$260,000</strong>'),
  );
  assert.match(oneSaleHtml, /Small-sample caveat: only 1 recorded/);

  const twoSaleHtml = renderEstimatesPanelHtml({
    label: 'Verified comparable sales \u2014 the set, not a valuation',
    radius_m: 1200,
    nominal_price_max: 100,
    sales: SAMPLE_COMP_SALES.slice(0, 2),
  });
  assert.ok(twoSaleHtml.includes('data-estimates-state="small-sample"'));
  assert.ok(
    twoSaleHtml.includes('data-estimate-stat="median">$300,000</strong>'),
  );
  assert.ok(
    twoSaleHtml.includes('data-estimate-stat="mean">$300,000</strong>'),
  );
  assert.match(twoSaleHtml, /Small-sample caveat: only 2 recorded/);
});

test('Stage 3 (e): HTTP handler renders permitted mocked AVM row with source + retrieval date and blocked/terms-denied rows as labeled unavailable', async () => {
  const fixture = makeFixtureReport({ pin: '0504_94_6' });
  fixture.sections.nearby_sales = {
    label: 'Verified comparable sales \u2014 the set, not a valuation',
    note: '',
    radius_m: 1200,
    nominal_price_max: 100,
    sales: SAMPLE_COMP_SALES,
  };

  let permittedCalls = 0;
  const adapters = [
    {
      id: 'permitted_avm',
      name: 'Civic AVM',
      accessPermitted: true,
      async fetchEstimate(parcel, { fetchImpl }) {
        permittedCalls += 1;
        const r = await fetchImpl(
          `https://civic-avm.example.test/${parcel.pin}`,
        );
        const body = await r.json();
        return { value: body.value };
      },
    },
    {
      id: 'blocked_avm',
      name: 'BlockedAVM',
      accessPermitted: true,
      async fetchEstimate() {
        const err = new Error('HTTP 403');
        err.status = 403;
        throw err;
      },
    },
    {
      id: 'redfin',
      name: 'Redfin',
      accessPermitted: false,
      unavailableReason: 'Prohibited by Terms of Use and robots.txt',
      async fetchEstimate() {
        throw new Error('Must never be invoked for terms-denied source');
      },
    },
  ];

  const fixedNow = () => Date.parse('2026-12-21T18:00:00Z');
  const handle = createPropertyPageHandler({
    env: CONFIGURED_ENV,
    now: fixedNow,
    sidecarFetch: async () => jsonResponse(fixture),
    avmAdapters: adapters,
    avmFetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ value: 412_500 }),
    }),
  });

  // SSR HTML check
  const pageRes = res();
  assert.equal(await handle(req('/property?pin=0504_94_6'), pageRes), true);
  assert.equal(pageRes.status, 200);
  assert.equal(permittedCalls, 1);

  assert.ok(pageRes.body.includes('Civic AVM estimate'));
  assert.ok(pageRes.body.includes('$412,500'));
  assert.ok(pageRes.body.includes('Retrieved 2026-12-21'));
  assert.ok(pageRes.body.includes('BlockedAVM estimate \u2014 not available'));
  assert.ok(pageRes.body.includes('Redfin estimate \u2014 not available'));
  assert.ok(
    pageRes.body.includes(
      'data-avm-source="blocked_avm" data-avm-status="blocked"',
    ),
  );
  assert.ok(
    pageRes.body.includes(
      'data-avm-source="redfin" data-avm-status="terms_denied"',
    ),
  );

  // API JSON check hits the polite single-parcel cache (still 1 fetch call).
  const apiRes = res();
  assert.equal(
    await handle(req('/api/property/report?pin=0504_94_6'), apiRes),
    true,
  );
  assert.equal(apiRes.status, 200);
  assert.equal(permittedCalls, 1);
  const parsed = JSON.parse(apiRes.body);
  assert.equal(parsed.sections.estimates.our_figures.median, 365_000);
  assert.equal(parsed.sections.estimates.our_figures.mean, 375_000);
  assert.equal(parsed.sections.estimates.third_party[0].value, 412_500);
  assert.equal(
    parsed.sections.estimates.third_party[0].retrievedDate,
    '2026-12-21',
  );
  assert.equal(parsed.sections.estimates.third_party[1].value, null);
  assert.equal(parsed.sections.estimates.third_party[1].status, 'blocked');
  assert.equal(parsed.sections.estimates.third_party[2].value, null);
  assert.equal(parsed.sections.estimates.third_party[2].status, 'terms_denied');
});

test('Stage 3: client script /property/app.js renders estimates panel and honesty language', () => {
  const js = renderPropertyJs();
  assert.ok(js.includes('renderEstimatesPanel'));
  assert.ok(js.includes('Median sale price'));
  assert.ok(js.includes('Average (mean) sale price'));
  assert.ok(js.includes('Third-party automated estimates'));
  assert.ok(js.includes('a statistic of the recorded sales set'));
});

// --- Stage 4: Local Agent Comp CTA on Property File report ----------------

test('Stage 4 (e): report page contains agent-comp CTA linking to /agent-comp with address + PIN and NO owner data', async () => {
  const fixture = makeFixtureReport({ pin: '0504_94_6' });

  // Locked SSR report HTML
  const lockedHtml = renderPropertyReportMarkup(fixture, {
    unlocked: false,
    env: CONFIGURED_ENV,
  });
  assert.ok(
    lockedHtml.includes("Want a local agent's own comp for this property?"),
  );
  const ctaMatch = lockedHtml.match(
    /<section class="card agent-comp-cta"[^>]*>([\s\S]*?)<\/section>/,
  );
  assert.ok(ctaMatch, 'expected agent-comp CTA section in SSR report');
  const ctaBlock = ctaMatch[1];
  const hrefMatch = ctaBlock.match(/href="([^"]+)"/);
  assert.ok(hrefMatch, 'expected CTA link href');
  const decodedHref = hrefMatch[1].replaceAll('&amp;', '&');
  const parsedUrl = new URL(decodedHref, 'https://capemaydispatch.com');
  assert.equal(parsedUrl.pathname, '/agent-comp');
  assert.equal(parsedUrl.searchParams.get('pin'), '0504_94_6');
  assert.equal(parsedUrl.searchParams.get('address'), '130 COUNTY RD');
  assert.deepEqual([...parsedUrl.searchParams.keys()].sort(), [
    'address',
    'pin',
  ]);
  assert.doesNotMatch(ctaBlock, /MACOMBER|KERRI|PO BOX 412|3882/i);

  // Even on an UNLOCKED report, the CTA link and CTA card NEVER carry owner/enrichment data.
  const unlockedHtml = renderPropertyReportMarkup(fixture, {
    unlocked: true,
    env: CONFIGURED_ENV,
  });
  const unlockedCta = unlockedHtml.match(
    /<section class="card agent-comp-cta"[^>]*>([\s\S]*?)<\/section>/,
  );
  assert.ok(unlockedCta);
  assert.doesNotMatch(unlockedCta[1], /MACOMBER|KERRI|PO BOX 412|3882/i);

  // Client script /property/app.js also renders the CTA with pin + address only.
  const js = renderPropertyJs();
  assert.ok(js.includes('renderAgentCompCta'));
  assert.ok(js.includes("Want a local agent's own comp for this property?"));
  assert.ok(js.includes('/agent-comp'));
});
