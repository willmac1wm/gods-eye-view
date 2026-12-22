/**
 * Stage 3 Property File estimates panel — pure comp-set statistics & injectable
 * third-party AVM adapter layer.
 *
 * Design rules:
 *   1. Our figures (Median sale price and Average (mean) sale price) are ALWAYS
 *      computed directly from the exact same `sections.nearby_sales.sales` array
 *      rendered beneath them — never a second, different set.
 *   2. Empty set -> NO figure and an honest insufficient-sales note.
 *      1–2 sales -> computed figure(s) accompanied by a plain small-sample caveat.
 *      Nothing is ever fabricated.
 *   3. Neither our figures nor third-party AVM rows are presented as an
 *      appraisal or valuation.
 *   4. Third-party AVM HARD ACCESS RULE:
 *      Never crawl or scrape a site whose Terms of Use or robots.txt prohibit
 *      automated access, and never circumvent a block (no header tricks, no
 *      mirrors). Before enabling any source (`accessPermitted: true`), its
 *      terms and robots.txt must be checked and documented here.
 */

export const DEFAULT_NEARBY_RADIUS_M = 1200;
export const DEFAULT_NOMINAL_PRICE_MAX = 100;
export const SMALL_SAMPLE_MAX = 2;

export const DEFAULT_AVM_TIMEOUT_MS = 5000;
export const DEFAULT_AVM_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_AVM_FAILURE_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_AVM_CACHE_MAX_ENTRIES = 500;

export const ESTIMATES_HONESTY_NOTE =
  'Every figure in this panel — our median and average sale price, and any third-party estimate — is a statistic of the recorded sales set or an external automated reference, not an appraisal or valuation of this parcel.';

/**
 * Redfin Terms of Use & robots.txt determination (checked live 2026-12-21):
 *
 *   - robots.txt (`https://www.redfin.com/robots.txt`, Last-Modified
 *     Tue, 15 Dec 2026 23:44:28 GMT), under `User-agent: *`, explicitly
 *     disallows all automated access to Redfin's property/estimate endpoints:
 *       Disallow: /stingray/
 *       Disallow: /myredfin/estimate
 *       Disallow: /what-is-my-home-worth
 *       Disallow: /owner-estimate/
 *       Disallow: /api/v1/properties/
 *
 *   - Terms of Use (`https://www.redfin.com/about/terms-of-use`) explicitly
 *     prohibit automated querying/scraping without prior written permission:
 *       "You may not automatedly crawl or query the Services for any purpose
 *        or by any means (including, without limitation, screen and database
 *        scraping, spiders, robots, crawlers and any other automated activity
 *        with the purpose of obtaining information from the Services) unless
 *        you have received prior express written permission from the applicable
 *        Redfin Company."
 *
 * Determination: PROHIBITED (`accessPermitted: false`). Under the hard access
 * rule, this adapter makes ZERO network calls to Redfin and renders an honest
 * labeled unavailable row ("Redfin estimate — not available").
 */
export const REDFIN_TERMS_DETERMINATION = Object.freeze({
  sourceId: 'redfin',
  source: 'Redfin',
  checkedDate: '2026-12-21',
  accessPermitted: false,
  robotsTxtUrl: 'https://www.redfin.com/robots.txt',
  termsUrl: 'https://www.redfin.com/about/terms-of-use',
  disallowedPaths: Object.freeze([
    '/stingray/',
    '/myredfin/estimate',
    '/what-is-my-home-worth',
    '/owner-estimate/',
    '/api/v1/properties/',
  ]),
  reason:
    'Redfin Terms of Use and robots.txt prohibit automated querying and estimate scraping without prior written permission.',
});

function formatMeters(radiusM) {
  const num = Number(radiusM);
  const safe = Number.isFinite(num) && num > 0 ? num : DEFAULT_NEARBY_RADIUS_M;
  return `${Math.round(safe).toLocaleString('en-US')} m`;
}

function formatDollarCutoff(amount) {
  const num = Number(amount);
  const safe =
    Number.isFinite(num) && num >= 0 ? num : DEFAULT_NOMINAL_PRICE_MAX;
  return `$${Math.round(safe).toLocaleString('en-US')}`;
}

function formatIsoDateUtc(ms) {
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  return d.toISOString().slice(0, 10);
}

/**
 * Compute median and average (mean) sale price directly from the report's
 * `sections.nearby_sales` set (never a second set).
 *
 * @param {object|null|undefined} nearbySales
 */
export function computeNearbySalesEstimates(nearbySales) {
  const rawSales = Array.isArray(nearbySales?.sales) ? nearbySales.sales : [];
  const rawRadius = Number(nearbySales?.radius_m);
  const radiusM =
    Number.isFinite(rawRadius) && rawRadius > 0
      ? rawRadius
      : DEFAULT_NEARBY_RADIUS_M;
  const rawNominal = Number(nearbySales?.nominal_price_max);
  const nominalMax =
    Number.isFinite(rawNominal) && rawNominal >= 0
      ? rawNominal
      : DEFAULT_NOMINAL_PRICE_MAX;

  const prices = [];
  for (const item of rawSales) {
    if (item == null || typeof item !== 'object') continue;
    const price = Number(item.price);
    if (Number.isFinite(price) && price > 0) {
      prices.push(price);
    }
  }

  const count = prices.length;
  const radiusLabel = formatMeters(radiusM);
  const nominalLabel = formatDollarCutoff(nominalMax);

  if (count === 0) {
    return {
      count: 0,
      radius_m: radiusM,
      nominal_price_max: nominalMax,
      median: null,
      mean: null,
      sufficient: false,
      small_sample: false,
      small_sample_caveat: null,
      formula: null,
      median_formula: null,
      mean_formula: null,
      empty_note: `Not enough recorded nearby sales within ${radiusLabel} to compute a median or average sale price (0 arm's-length sales in the current extract; nominal transfers excluded). No figure is computed or fabricated.`,
      honesty_note: ESTIMATES_HONESTY_NOTE,
    };
  }

  const sorted = [...prices].sort((a, b) => a - b);
  const mid = Math.floor(count / 2);
  const median =
    count % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const sum = sorted.reduce((acc, p) => acc + p, 0);
  const mean = sum / count;

  const saleWord = count === 1 ? "arm's-length sale" : "arm's-length sales";
  const tail = `of the ${count} ${saleWord} within ${radiusLabel} shown below; nominal transfers (${nominalLabel} or less) excluded.`;
  const medianFormula = `Median ${tail}`;
  const meanFormula = `Average (mean) ${tail}`;
  const formula = `Median and average (mean) ${tail}`;

  const smallSample = count <= SMALL_SAMPLE_MAX;
  const smallSampleCaveat =
    count === 1
      ? `Small-sample caveat: only 1 recorded arm's-length sale was found within ${radiusLabel}. A single nearby sale is too small a sample to read as a market trend.`
      : count === 2
        ? `Small-sample caveat: only 2 recorded arm's-length sales were found within ${radiusLabel}. A two-sale sample is very small and sensitive to outliers.`
        : null;

  return {
    count,
    radius_m: radiusM,
    nominal_price_max: nominalMax,
    median,
    mean,
    sufficient: true,
    small_sample: smallSample,
    small_sample_caveat: smallSampleCaveat,
    formula,
    median_formula: medianFormula,
    mean_formula: meanFormula,
    empty_note: null,
    honesty_note: ESTIMATES_HONESTY_NOTE,
  };
}

/**
 * Default Redfin AVM adapter — ships as terms-denied (zero network calls) per
 * REDFIN_TERMS_DETERMINATION above.
 */
export function createRedfinAvmAdapter() {
  return {
    id: REDFIN_TERMS_DETERMINATION.sourceId,
    name: REDFIN_TERMS_DETERMINATION.source,
    accessPermitted: REDFIN_TERMS_DETERMINATION.accessPermitted,
    termsCheckedDate: REDFIN_TERMS_DETERMINATION.checkedDate,
    termsDetermination: REDFIN_TERMS_DETERMINATION,
    unavailableReason: REDFIN_TERMS_DETERMINATION.reason,
    async fetchEstimate() {
      return {
        status: 'terms_denied',
        reason: REDFIN_TERMS_DETERMINATION.reason,
      };
    },
  };
}

export function defaultAvmAdapters() {
  return [createRedfinAvmAdapter()];
}

function makeUnavailableRow(adapter, status, reason, { cached = false } = {}) {
  const source = String(adapter?.name || adapter?.id || 'Third-party');
  return {
    sourceId: String(adapter?.id || source.toLowerCase()),
    source,
    status,
    available: false,
    value: null,
    retrievedDate: null,
    label: `${source} estimate — not available`,
    reason: reason || 'Estimate unavailable.',
    cached,
  };
}

function makeAvailableRow(
  adapter,
  value,
  retrievedDate,
  { note = null, cached = false } = {},
) {
  const source = String(adapter?.name || adapter?.id || 'Third-party');
  return {
    sourceId: String(adapter?.id || source.toLowerCase()),
    source,
    status: 'available',
    available: true,
    value,
    retrievedDate,
    label: `${source} estimate`,
    note,
    cached,
  };
}

/**
 * Synchronous unavailable rows for any adapters whose terms prohibit automated
 * access. Used as a safe zero-network fallback when rendering a report model
 * directly without running the async resolver.
 */
export function defaultUnavailableAvmRows(adapters = defaultAvmAdapters()) {
  if (!Array.isArray(adapters)) return [];
  return adapters.map((adapter) =>
    makeUnavailableRow(
      adapter,
      adapter?.accessPermitted === true ? 'unavailable' : 'terms_denied',
      adapter?.unavailableReason ||
        'Automated access is not permitted by source terms of use or robots.txt.',
    ),
  );
}

function evictCacheIfFull(cache, maxEntries) {
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

/**
 * Create a polite, single-parcel, cached, timeout-bounded, fully injectable
 * third-party AVM resolver.
 *
 * One adapter per source. Any adapter with `accessPermitted !== true` is
 * short-circuited BEFORE calling `fetchEstimate` or `fetchImpl`.
 */
export function createAvmResolver({
  adapters = defaultAvmAdapters(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  cache = new Map(),
  cacheTtlMs = DEFAULT_AVM_CACHE_TTL_MS,
  failureCooldownMs = DEFAULT_AVM_FAILURE_COOLDOWN_MS,
  maxCacheEntries = DEFAULT_AVM_CACHE_MAX_ENTRIES,
  timeoutMs = DEFAULT_AVM_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const adapterList = Array.isArray(adapters) ? adapters : [];

  return async function resolveAvmEstimates(parcel) {
    const pin = String(parcel?.pin || '').trim();
    const rows = [];

    for (const adapter of adapterList) {
      if (!adapter || typeof adapter !== 'object') continue;
      const sourceId = String(adapter.id || adapter.name || 'avm');

      // Hard access rule gate: never fetch when terms/robots prohibit access.
      if (adapter.accessPermitted !== true) {
        rows.push(
          makeUnavailableRow(
            adapter,
            'terms_denied',
            adapter.unavailableReason ||
              'Automated access is not permitted by source terms of use or robots.txt.',
          ),
        );
        continue;
      }

      if (typeof adapter.fetchEstimate !== 'function') {
        rows.push(
          makeUnavailableRow(
            adapter,
            'unavailable',
            'Adapter has no fetch implementation.',
          ),
        );
        continue;
      }

      const cacheKey = pin ? `${sourceId}:${pin}` : null;
      const ts = now();
      if (cacheKey && cache.has(cacheKey)) {
        const entry = cache.get(cacheKey);
        if (entry && ts < entry.expiresAt) {
          rows.push({ ...entry.row, cached: true });
          continue;
        }
        cache.delete(cacheKey);
      }

      const controller = new AbortController();
      const boundedTimeout =
        Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : DEFAULT_AVM_TIMEOUT_MS;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, boundedTimeout);
      if (typeof timer.unref === 'function') timer.unref();

      let row;
      try {
        const raw = await adapter.fetchEstimate(parcel, {
          fetchImpl,
          signal: controller.signal,
          timeoutMs: boundedTimeout,
          now,
        });

        const rawStatus = String(raw?.status || '').toLowerCase();
        const val = Number(raw?.value);

        if (
          rawStatus === 'terms_denied' ||
          rawStatus === 'blocked' ||
          rawStatus === 'unavailable' ||
          rawStatus === 'timeout' ||
          rawStatus === 'error'
        ) {
          row = makeUnavailableRow(adapter, rawStatus, raw?.reason);
        } else if (Number.isFinite(val) && val > 0) {
          const retrievedDate =
            typeof raw?.retrievedDate === 'string' && raw.retrievedDate.trim()
              ? raw.retrievedDate.trim()
              : formatIsoDateUtc(now());
          row = makeAvailableRow(adapter, val, retrievedDate, {
            note: raw?.note || null,
            cached: false,
          });
        } else {
          row = makeUnavailableRow(
            adapter,
            'unavailable',
            raw?.reason || 'No valid estimate returned by source.',
          );
        }
      } catch (err) {
        const httpStatus = Number(err?.status || err?.statusCode);
        const isTimeout =
          timedOut ||
          err?.name === 'AbortError' ||
          err?.name === 'TimeoutError' ||
          err?.code === 'ETIMEDOUT';
        const isBlocked =
          httpStatus === 403 ||
          httpStatus === 429 ||
          err?.code === 'BLOCKED' ||
          err?.code === 'TERMS_DENIED';
        const status = isTimeout
          ? 'timeout'
          : isBlocked
            ? 'blocked'
            : 'unavailable';
        const reason = isTimeout
          ? 'Source request timed out.'
          : isBlocked
            ? 'Source declined automated request.'
            : 'Source request failed.';
        row = makeUnavailableRow(adapter, status, reason);
      } finally {
        clearTimeout(timer);
      }

      if (cacheKey) {
        const ttl = row.available ? cacheTtlMs : failureCooldownMs;
        if (Number.isFinite(ttl) && ttl > 0) {
          evictCacheIfFull(cache, maxCacheEntries);
          cache.set(cacheKey, { row, expiresAt: now() + ttl });
        }
      }

      rows.push(row);
    }

    return rows;
  };
}

/**
 * Build the complete `estimates` section object synchronously from a report
 * model and an optional list of pre-resolved AVM rows.
 */
export function buildReportEstimates(report, { avmRows = null } = {}) {
  const nearbySales = report?.sections?.nearby_sales || null;
  const ourFigures = computeNearbySalesEstimates(nearbySales);
  const thirdParty = Array.isArray(avmRows)
    ? avmRows
    : Array.isArray(report?.sections?.estimates?.third_party)
      ? report.sections.estimates.third_party
      : defaultUnavailableAvmRows();

  return {
    our_figures: ourFigures,
    third_party: thirdParty,
    honesty_note: ESTIMATES_HONESTY_NOTE,
  };
}

/**
 * Attach `sections.estimates` to a shallow clone of a sidecar report model,
 * resolving third-party AVM adapters politely for this single parcel.
 */
export async function attachReportEstimates(
  report,
  { avmResolver = createAvmResolver() } = {},
) {
  if (!report || typeof report !== 'object' || report.ok === false) {
    return report;
  }
  const parcel = {
    pin: report.pin || '',
    address: report.address || '',
    town: report.town || '',
    county: report.county || '',
    centroid: report.centroid || null,
  };
  const avmRows =
    typeof avmResolver === 'function'
      ? await avmResolver(parcel)
      : defaultUnavailableAvmRows();
  const estimates = buildReportEstimates(report, { avmRows });
  const sections =
    report.sections && typeof report.sections === 'object'
      ? { ...report.sections, estimates }
      : { estimates };
  return {
    ...report,
    sections,
  };
}
