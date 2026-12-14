/**
 * Power outages for Cape May, Atlantic and Cumberland counties, town by
 * town, from MassOutage.com — the same lawful aggregator the globe
 * outages layer uses (server/providers/outages.js).
 *
 * REMOVED 2026-12-13: this source used to poll Atlantic City Electric's
 * own outage-map backend (Exelon's Kubra Storm Center) with hardcoded
 * view IDs and a browser-style User-Agent. Exelon's terms prohibit
 * automated collection from its sites, so that upstream is gone
 * entirely — no Kubra IDs, no ACE outage-map URLs, no browser-UA
 * spoofing anywhere in this file.
 *
 * Upstream (base https://massoutage.com/api/v1/live/counties):
 *   GET /<fips>                 county headline (customers out / tracked)
 *   GET /<fips>/areas?active=true   per-town breakdown (with bbox)
 * for FIPS 34009 (Cape May), 34001 (Atlantic) and 34011 (Cumberland).
 * Town map points are the centre of the area bbox MassOutage publishes —
 * no geocoding step is needed any more.
 *
 * MassOutage data is licensed CC BY 4.0 and is an unofficial aggregate of
 * public utility + government data (its live sources include DOE/ORNL
 * ODIN). Counts are aggregator-reported, NOT utility-authoritative: for
 * operational decisions confirm with the utility / NJOEM / DOE EAGLE-I.
 * PowerOutage.us is NOT a source: its terms prohibit scraping and its
 * API is paid.
 *
 * Auth/rate budget: keyless works; an optional free key
 * (MASSOUTAGE_API_KEY, same env var as the globe proxy) is sent as
 * `Authorization: Bearer` when set. This source makes 6 upstream calls
 * per refresh on a 10-minute TTL (the globe proxy makes 3 per 5 min);
 * on a keyless 429 the shared createSource backoff (15 min) serves the
 * last good envelope instead of hammering the upstream.
 */
import { createSource, fetchJson } from './core.js';

export const OUTAGE_COUNTIES = Object.freeze([
  Object.freeze({ fips: '34009', name: 'Cape May' }),
  Object.freeze({ fips: '34001', name: 'Atlantic' }),
  Object.freeze({ fips: '34011', name: 'Cumberland' }),
]);

const BASE = 'https://massoutage.com/api/v1/live/counties';
export const MASSOUTAGE_SOURCE = Object.freeze({
  name: 'MassOutage (massoutage.com), unofficial aggregate',
  url: 'https://massoutage.com',
  license:
    'CC BY 4.0 (MassOutage, massoutage.com) — unofficial aggregate of public utility and government outage data; counts are aggregator-reported, not utility-authoritative',
});

function townLabel(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\btwp\b/g, 'township')
    .replace(/\bboro\b/g, 'borough')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Centre of a MassOutage area bbox [west, south, east, north], or null. */
function bboxCentre(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const [west, south, east, north] = bbox.map(Number);
  if (![west, south, east, north].every(Number.isFinite)) return null;
  return { lat: (south + north) / 2, lon: (west + east) / 2 };
}

function outageColor(out) {
  return out === 0
    ? '#4cc9f0'
    : out < 50
      ? '#ffd43b'
      : out < 500
        ? '#ff9f1a'
        : '#ff3b3b';
}

/**
 * Shape one county's MassOutage payloads into the local source's county
 * summary row + town features. Pure — unit-tested in outages.test.mjs.
 * `countyPayload` is the /<fips> response, `areasPayload` the
 * /<fips>/areas response; either may be null (treated as empty).
 */
export function shapeCountyOutages(
  { fips, name },
  countyPayload,
  areasPayload,
) {
  const data = countyPayload?.data || {};
  const out = finiteOr(data.customers_out, 0);
  const county = {
    county: name,
    out,
    served: finiteOr(data.customers_tracked, null),
    outages: finiteOr(data.incident_count, 0),
    etr: data.worst_etr ?? null,
  };
  const rows = Array.isArray(areasPayload?.data) ? areasPayload.data : [];
  const features = rows.map((row) => {
    const town = townLabel(row?.name);
    const townOut = finiteOr(row?.customers_out, 0);
    const served = finiteOr(row?.customers_served, null);
    const pct = finiteOr(row?.pct_out, null);
    return {
      id: `massoutage:${fips}:${String(row?.name || '')}`,
      kind: 'outage-town',
      geometry: (() => {
        const centre = bboxCentre(row?.bbox);
        return centre
          ? { type: 'Point', lat: centre.lat, lon: centre.lon }
          : null;
      })(),
      title: town,
      county: name,
      customersOut: townOut,
      customersServed: served,
      percentOut:
        pct != null
          ? Math.round(pct * 10) / 10
          : served
            ? Math.round((1000 * townOut) / served) / 10
            : null,
      outageCount: finiteOr(row?.incident_count, 0),
      etr: row?.etr ?? null,
      status: 'reported',
      observedAt: row?.as_of ?? areasPayload?.as_of ?? data.as_of ?? null,
      color: outageColor(townOut),
      label: townOut
        ? `${town} · ${townOut.toLocaleString('en-US')} out`
        : `${town} · 0 out`,
      showOnMap: townOut > 0,
    };
  });
  return { county, features };
}

/** Shape all counties' payloads into the { features, summary } load result. */
export function shapeLocalOutages(entries) {
  const counties = [];
  const features = [];
  let reportGenerated = null;
  for (const entry of entries || []) {
    const { county, features: countyFeatures } = shapeCountyOutages(
      entry.county,
      entry.countyPayload,
      entry.areasPayload,
    );
    counties.push(county);
    features.push(...countyFeatures);
    const asOf =
      entry.countyPayload?.data?.as_of || entry.areasPayload?.as_of || null;
    if (asOf && (!reportGenerated || asOf > reportGenerated))
      reportGenerated = asOf;
  }
  if (!counties.length) throw new Error('Outage report had no shore counties');
  features.sort((a, b) => b.customersOut - a.customersOut);
  return {
    features,
    summary: {
      counties,
      totalOut: counties.reduce((n, c) => n + c.out, 0),
      reportGenerated,
      townsWithOutages: features.filter((f) => f.customersOut > 0).length,
    },
  };
}

async function load() {
  const key = String(process.env.MASSOUTAGE_API_KEY || '').trim();
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const entries = await Promise.all(
    OUTAGE_COUNTIES.map(async (county) => {
      const [countyPayload, areasPayload] = await Promise.all([
        fetchJson(`${BASE}/${county.fips}`, { headers }),
        fetchJson(`${BASE}/${county.fips}/areas?active=true`, { headers }),
      ]);
      return { county, countyPayload, areasPayload };
    }),
  );
  return shapeLocalOutages(entries);
}

export const outages = createSource({
  name: 'power-outages',
  source: MASSOUTAGE_SOURCE,
  ttlMs: 10 * 60e3,
  staleAfterMs: 30 * 60e3,
  load,
});
