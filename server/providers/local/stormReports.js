/**
 * Local Storm Reports (LSRs) for Cape May, Atlantic and Cumberland
 * counties, from the Iowa Environmental Mesonet (IEM) GeoJSON service.
 *
 * LSRs are the structured, geolocated ground-truth reports NWS forecast
 * offices issue from spotter, agency and sensor reports during storms:
 * tornadoes, hail, wind damage and gusts, flooding, snow and more. NWS
 * Mount Holly (PHI) covers this area. IEM ingests the LSR text products
 * in near-real time and republishes them as GeoJSON:
 *
 *   https://mesonet.agron.iastate.edu/geojson/lsr.geojson
 *
 * Verified live 2026-12-13: the service's `wfo`/`wfos`/`hours` filters
 * are unreliable (a `wfo=PHI&hours=24` request returned reports from
 * every WFO in the country), while an explicit `sts`/`ets` window plus
 * a spatial bounding box filters correctly — a bbox pull for
 * 2026-11-26 returned exactly the in-box reports, and a 2026 bbox pull
 * returned 54 Cape May County reports (coastal flooding in Stone Harbor
 * and Wildwood, a tornado and waterspout at Cape May Point, flash
 * flooding in Cape May and North Wildwood, wind damage in Middle and
 * Lower Townships). So this source always sends an explicit 24 h
 * sts/ets window and the South Jersey bbox, and ALSO filters to the
 * bbox client-side (core.inBox) so an upstream filter regression can
 * never paint out-of-area reports on the county map.
 *
 * Cost $0, no key. IEM states its data "may be used freely by anyone
 * for any lawful purpose (including commercial)"; credit IEM / NWS.
 */
import {
  createSource,
  fetchJson,
  inBox,
  num,
  SOUTH_JERSEY_BBOX,
} from './core.js';

export const LSR_LOOKBACK_MS = 24 * 3600e3;
const MAX_FEATURES = 200;

const TYPE_COLOR = [
  [/tornado/, '#c13bff'],
  [/waterspout/, '#c13bff'],
  [/funnel/, '#c13bff'],
  [/hail/, '#ffd43b'],
  [/flood/, '#4cc9f0'],
  [/wind dmg|wnd dmg|damage/, '#ff3b3b'],
  [/wind|wnd/, '#ff9f1a'],
  [/snow|ice|freezing|blizzard/, '#e8f4ff'],
  [/rain/, '#3ba7ff'],
  [/marine/, '#2fd4c4'],
];

export function stormReportColor(typeText) {
  const t = String(typeText || '').toLowerCase();
  for (const [re, color] of TYPE_COLOR) if (re.test(t)) return color;
  return '#ffb020';
}

function titleCase(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** One report's dedupe identity: product + valid time + type + place. */
export function stormReportKey(p, lat, lon) {
  return [
    p.product_id || '',
    p.valid || '',
    p.type || '',
    lat,
    lon,
    String(p.city || '').toLowerCase(),
  ].join('|');
}

/**
 * Normalize an IEM LSR GeoJSON payload into local features. Pure: the
 * caller supplies `now` so tests are deterministic. Reports outside
 * the South Jersey bbox, without a usable position or valid time, or
 * older than the lookback window are dropped; exact re-issues of the
 * same report (same product, time, type and place) are de-duplicated.
 */
export function normalizeStormReports(payload, now = Date.now()) {
  const raw = Array.isArray(payload?.features) ? payload.features : [];
  const seen = new Set();
  const features = [];
  for (const f of raw) {
    const p = f?.properties || {};
    const coords = f?.geometry?.coordinates;
    const lat = num(p.lat ?? coords?.[1]);
    const lon = num(p.lon ?? coords?.[0]);
    if (lat === null || lon === null || !inBox(lat, lon)) continue;
    const valid = p.valid ? new Date(p.valid).toISOString() : null;
    if (!valid) continue;
    const age = now - Date.parse(valid);
    if (age > LSR_LOOKBACK_MS || age < -3600e3) continue;
    const key = stormReportKey(p, lat, lon);
    if (seen.has(key)) continue;
    seen.add(key);
    const typeText = String(p.typetext || 'Storm Report').trim();
    const city = String(p.city || '').trim();
    const county = String(p.county || '').trim();
    const magnitude =
      p.magf !== null && p.magf !== undefined && p.magf !== ''
        ? num(p.magf)
        : null;
    const magnitudeText =
      magnitude !== null
        ? `${p.magnitude ?? magnitude}${p.unit ? ` ${String(p.unit).toLowerCase()}` : ''}`
        : null;
    const place = city || county || 'South Jersey';
    features.push({
      id: `lsr:${key.replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 120)}`,
      kind: 'storm-report',
      geometry: { type: 'Point', lat, lon },
      title: `${titleCase(typeText)} · ${place}`,
      reportType: typeText,
      typeCode: p.type || null,
      magnitude,
      magnitudeText,
      qualifier: p.qualifier || null, // M measured, E estimated, U unknown
      city: city || null,
      county: county || null,
      state: p.state || p.st || null,
      wfo: p.wfo || null,
      reporter: p.source || null,
      narrative: p.remark || null,
      productId: p.product_id || null,
      status: 'reported',
      observedAt: valid,
      color: stormReportColor(typeText),
      label: `${titleCase(typeText)} · ${place}${magnitudeText ? ` · ${magnitudeText}` : ''}`,
    });
  }
  features.sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  return features.slice(0, MAX_FEATURES);
}

export function lsrUrl(now = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const b = SOUTH_JERSEY_BBOX;
  return (
    `https://mesonet.agron.iastate.edu/geojson/lsr.geojson` +
    `?west=${b.west}&east=${b.east}&south=${b.south}&north=${b.north}` +
    `&sts=${encodeURIComponent(iso(now - LSR_LOOKBACK_MS))}` +
    `&ets=${encodeURIComponent(iso(now))}`
  );
}

async function load() {
  const payload = await fetchJson(lsrUrl());
  const features = normalizeStormReports(payload);
  const byType = {};
  for (const f of features)
    byType[f.reportType] = (byType[f.reportType] || 0) + 1;
  return {
    features,
    note: features.length
      ? null
      : 'No Local Storm Reports in the South Jersey area in the last 24 hours.',
    summary: {
      reports: features.length,
      byType,
      latest: features[0]?.observedAt || null,
      windowHours: LSR_LOOKBACK_MS / 3600e3,
    },
  };
}

export const stormReports = createSource({
  name: 'storm-reports',
  source: {
    name: 'Iowa Environmental Mesonet / NWS Local Storm Reports',
    url: 'https://mesonet.agron.iastate.edu/geojson/lsr.geojson',
    license:
      'IEM data may be used freely for any lawful purpose; reports originate with the National Weather Service (public domain). Credit: Iowa Environmental Mesonet / NWS.',
  },
  ttlMs: 90e3, // poll every ~90 s; LSRs arrive minutes after issuance
  staleAfterMs: 10 * 60e3,
  load,
});
