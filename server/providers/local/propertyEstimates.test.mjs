import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AVM_CACHE_TTL_MS,
  ESTIMATES_HONESTY_NOTE,
  REDFIN_TERMS_DETERMINATION,
  attachReportEstimates,
  buildReportEstimates,
  computeNearbySalesEstimates,
  createAvmResolver,
  createRedfinAvmAdapter,
  defaultAvmAdapters,
} from './propertyEstimates.js';

function makeSales(prices) {
  return prices.map((price, idx) => ({
    pin: `0504_94_${idx + 10}`,
    address: `${100 + idx * 2} COUNTY RD`,
    town: 'DENNIS TWP',
    prop_class: '2',
    price,
    date: `202${idx % 6}-06-15`,
    distance_m: 120 + idx * 100,
  }));
}

// --- (a) Median / mean math on fixture sets -------------------------------

test('(a) odd count comp set computes exact median and mean from unsorted sales', () => {
  // Unsorted prices: [500k, 250k, 310k, 420k, 270k]
  // Sorted: [250k, 270k, 310k, 420k, 500k] -> median = 310k, mean = 350k
  const result = computeNearbySalesEstimates({
    radius_m: 1200,
    nominal_price_max: 100,
    sales: makeSales([500_000, 250_000, 310_000, 420_000, 270_000]),
  });

  assert.equal(result.count, 5);
  assert.equal(result.sufficient, true);
  assert.equal(result.small_sample, false);
  assert.equal(result.small_sample_caveat, null);
  assert.equal(result.median, 310_000);
  assert.equal(result.mean, 350_000);
  assert.equal(result.empty_note, null);
});

test('(a) even count comp set computes median as mean of the two middle values', () => {
  // 8 sales (William's canonical set size), intentionally unsorted:
  // Sorted: [200k, 240k, 280k, 310k, 350k, 400k, 440k, 580k]
  // Middle two: 310k & 350k -> median = 330k; sum = 2,800,000 -> mean = 350k
  const result = computeNearbySalesEstimates({
    radius_m: 1200,
    nominal_price_max: 100,
    sales: makeSales([
      400_000, 200_000, 580_000, 310_000, 280_000, 440_000, 240_000, 350_000,
    ]),
  });

  assert.equal(result.count, 8);
  assert.equal(result.sufficient, true);
  assert.equal(result.small_sample, false);
  assert.equal(result.median, 330_000);
  assert.equal(result.mean, 350_000);

  // Fractional even median: (200,000 + 200,001) / 2 = 200,000.5
  const fractional = computeNearbySalesEstimates({
    radius_m: 1200,
    sales: makeSales([200_001, 200_000]),
  });
  assert.equal(fractional.count, 2);
  assert.equal(fractional.median, 200_000.5);
  assert.equal(fractional.mean, 200_000.5);
  assert.equal(fractional.small_sample, true);
  assert.match(fractional.small_sample_caveat, /2 recorded arm's-length sales/);
});

test('(a) single sale comp set returns that price with a small-sample caveat', () => {
  const result = computeNearbySalesEstimates({
    radius_m: 1200,
    nominal_price_max: 100,
    sales: makeSales([315_000]),
  });

  assert.equal(result.count, 1);
  assert.equal(result.sufficient, true);
  assert.equal(result.small_sample, true);
  assert.equal(result.median, 315_000);
  assert.equal(result.mean, 315_000);
  assert.ok(result.small_sample_caveat);
  assert.match(result.small_sample_caveat, /only 1 recorded arm's-length sale/);
});

test('(a) empty comp set computes NO figure and emits an honest insufficient-sales note', () => {
  const result = computeNearbySalesEstimates({
    radius_m: 1200,
    nominal_price_max: 100,
    sales: [],
  });

  assert.equal(result.count, 0);
  assert.equal(result.sufficient, false);
  assert.equal(result.small_sample, false);
  assert.equal(result.median, null);
  assert.equal(result.mean, null);
  assert.equal(result.formula, null);
  assert.equal(result.median_formula, null);
  assert.equal(result.mean_formula, null);
  assert.ok(result.empty_note);
  assert.match(result.empty_note, /Not enough recorded nearby sales/);
  assert.match(result.empty_note, /1,200 m/);
  assert.ok(
    !/\$/.test(result.empty_note),
    'empty-set note should contain no dollar figure',
  );
});

// --- (b) Formula text reflects actual N and radius ------------------------

test('(b) formula text matches William format and reflects actual N and radius_m', () => {
  const eight = computeNearbySalesEstimates({
    radius_m: 1200,
    nominal_price_max: 100,
    sales: makeSales([
      250_000, 275_000, 300_000, 325_000, 350_000, 375_000, 400_000, 425_000,
    ]),
  });
  assert.equal(
    eight.median_formula,
    "Median of the 8 arm's-length sales within 1,200 m shown below; nominal transfers ($100 or less) excluded.",
  );
  assert.equal(
    eight.mean_formula,
    "Average (mean) of the 8 arm's-length sales within 1,200 m shown below; nominal transfers ($100 or less) excluded.",
  );

  const customRadius = computeNearbySalesEstimates({
    radius_m: 800,
    nominal_price_max: 100,
    sales: makeSales([300_000, 400_000, 500_000]),
  });
  assert.equal(
    customRadius.median_formula,
    "Median of the 3 arm's-length sales within 800 m shown below; nominal transfers ($100 or less) excluded.",
  );
  assert.equal(
    customRadius.mean_formula,
    "Average (mean) of the 3 arm's-length sales within 800 m shown below; nominal transfers ($100 or less) excluded.",
  );

  const single = computeNearbySalesEstimates({
    radius_m: 650,
    nominal_price_max: 100,
    sales: makeSales([290_000]),
  });
  assert.equal(
    single.median_formula,
    "Median of the 1 arm's-length sale within 650 m shown below; nominal transfers ($100 or less) excluded.",
  );
  assert.equal(
    single.mean_formula,
    "Average (mean) of the 1 arm's-length sale within 650 m shown below; nominal transfers ($100 or less) excluded.",
  );
});

// --- (e) Third-party AVM adapter layer (zero live calls) ------------------

test('(e) default Redfin adapter documents terms prohibition, makes ZERO network calls, and returns labeled unavailable row', async () => {
  const redfin = createRedfinAvmAdapter();
  assert.equal(redfin.id, 'redfin');
  assert.equal(redfin.name, 'Redfin');
  assert.equal(redfin.accessPermitted, false);
  assert.equal(REDFIN_TERMS_DETERMINATION.accessPermitted, false);
  assert.equal(REDFIN_TERMS_DETERMINATION.checkedDate, '2026-12-21');
  assert.ok(REDFIN_TERMS_DETERMINATION.disallowedPaths.includes('/stingray/'));
  assert.ok(
    REDFIN_TERMS_DETERMINATION.disallowedPaths.includes('/myredfin/estimate'),
  );

  let fetchCount = 0;
  const resolve = createAvmResolver({
    adapters: defaultAvmAdapters(),
    fetchImpl: async () => {
      fetchCount += 1;
      throw new Error('Must never call fetch for a terms-denied adapter');
    },
  });

  const rows = await resolve({
    pin: '0504_94_6',
    address: '130 COUNTY RD',
    town: 'DENNIS TWP',
  });
  assert.equal(fetchCount, 0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceId, 'redfin');
  assert.equal(rows[0].source, 'Redfin');
  assert.equal(rows[0].status, 'terms_denied');
  assert.equal(rows[0].available, false);
  assert.equal(rows[0].value, null);
  assert.equal(rows[0].retrievedDate, null);
  assert.equal(rows[0].label, 'Redfin estimate — not available');
});

test('(e) mocked permitted AVM adapter returns labeled row with source + retrieval date and caches per parcel', async () => {
  let clock = Date.parse('2026-12-21T16:30:00Z');
  let fetchCalls = 0;

  const mockPermittedAdapter = {
    id: 'mock_avm',
    name: 'County Mock AVM',
    accessPermitted: true,
    async fetchEstimate(parcel, { fetchImpl, signal }) {
      const resp = await fetchImpl(
        `https://avm.example.test/estimate?pin=${encodeURIComponent(parcel.pin)}`,
        { signal },
      );
      const data = await resp.json();
      return { value: data.estimate };
    },
  };

  const resolve = createAvmResolver({
    adapters: [mockPermittedAdapter],
    now: () => clock,
    fetchImpl: async (url, init) => {
      fetchCalls += 1;
      assert.match(String(url), /pin=0504_94_6/);
      assert.ok(init?.signal instanceof AbortSignal);
      return {
        ok: true,
        status: 200,
        json: async () => ({ estimate: 418_500 }),
      };
    },
  });

  const first = await resolve({ pin: '0504_94_6', address: '130 COUNTY RD' });
  assert.equal(fetchCalls, 1);
  assert.equal(first.length, 1);
  assert.deepEqual(first[0], {
    sourceId: 'mock_avm',
    source: 'County Mock AVM',
    status: 'available',
    available: true,
    value: 418_500,
    retrievedDate: '2026-12-21',
    label: 'County Mock AVM estimate',
    note: null,
    cached: false,
  });

  // Polite single-parcel cache hit: no second network call within TTL.
  const second = await resolve({ pin: '0504_94_6', address: '130 COUNTY RD' });
  assert.equal(fetchCalls, 1);
  assert.equal(second[0].cached, true);
  assert.equal(second[0].value, 418_500);
  assert.equal(second[0].retrievedDate, '2026-12-21');

  // After TTL expires, refreshes politely.
  clock += DEFAULT_AVM_CACHE_TTL_MS + 1000;
  const third = await resolve({ pin: '0504_94_6', address: '130 COUNTY RD' });
  assert.equal(fetchCalls, 2);
  assert.equal(third[0].cached, false);
  assert.equal(third[0].retrievedDate, '2026-12-22');
});

test('(e) mocked blocked, terms-denied, erroring, and timed-out AVM adapters render labeled unavailable rows with no value', async () => {
  let deniedFetchInvoked = false;
  const adapters = [
    {
      id: 'denied_src',
      name: 'DeniedSource',
      accessPermitted: false,
      async fetchEstimate() {
        deniedFetchInvoked = true;
        return { value: 999_999 };
      },
    },
    {
      id: 'blocked_src',
      name: 'BlockedSource',
      accessPermitted: true,
      async fetchEstimate() {
        const err = new Error('Forbidden');
        err.status = 403;
        throw err;
      },
    },
    {
      id: 'timeout_src',
      name: 'SlowSource',
      accessPermitted: true,
      async fetchEstimate(_parcel, { signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    },
    {
      id: 'broken_src',
      name: 'BrokenSource',
      accessPermitted: true,
      async fetchEstimate() {
        return { value: null, reason: 'No parcel match' };
      },
    },
  ];

  const resolve = createAvmResolver({
    adapters,
    timeoutMs: 25,
    fetchImpl: async () => {
      throw new Error('No real network call expected');
    },
  });

  const rows = await resolve({ pin: '0504_94_6' });
  assert.equal(deniedFetchInvoked, false);
  assert.equal(rows.length, 4);

  assert.equal(rows[0].status, 'terms_denied');
  assert.equal(rows[0].available, false);
  assert.equal(rows[0].value, null);
  assert.equal(rows[0].label, 'DeniedSource estimate — not available');

  assert.equal(rows[1].status, 'blocked');
  assert.equal(rows[1].available, false);
  assert.equal(rows[1].value, null);
  assert.equal(rows[1].label, 'BlockedSource estimate — not available');

  assert.equal(rows[2].status, 'timeout');
  assert.equal(rows[2].available, false);
  assert.equal(rows[2].value, null);
  assert.equal(rows[2].label, 'SlowSource estimate — not available');

  assert.equal(rows[3].status, 'unavailable');
  assert.equal(rows[3].available, false);
  assert.equal(rows[3].value, null);
  assert.equal(rows[3].label, 'BrokenSource estimate — not available');
});

test('attachReportEstimates attaches estimates without mutating the input report', async () => {
  const input = {
    ok: true,
    pin: '0504_94_6',
    address: '130 COUNTY RD',
    town: 'DENNIS TWP',
    sections: {
      nearby_sales: {
        label: 'Verified comparable sales — the set, not a valuation',
        radius_m: 1200,
        nominal_price_max: 100,
        sales: makeSales([300_000, 400_000, 500_000]),
      },
    },
  };

  const out = await attachReportEstimates(input);
  assert.equal(input.sections.estimates, undefined);
  assert.equal(out.sections.estimates.our_figures.median, 400_000);
  assert.equal(out.sections.estimates.our_figures.mean, 400_000);
  assert.equal(out.sections.estimates.honesty_note, ESTIMATES_HONESTY_NOTE);
  assert.equal(out.sections.estimates.third_party[0].sourceId, 'redfin');
  assert.equal(
    out.sections.estimates.third_party[0].label,
    'Redfin estimate — not available',
  );

  // buildReportEstimates matches synchronously
  const sync = buildReportEstimates(input);
  assert.equal(sync.our_figures.median, 400_000);
  assert.equal(sync.third_party[0].label, 'Redfin estimate — not available');
});
