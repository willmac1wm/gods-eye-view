/**
 * Telraam traffic counts — DORMANT-READY provider, deliberately no
 * map layer in this pass.
 *
 * Telraam is a citizen traffic-count network (cars, bikes, pedestrians,
 * heavy vehicles per street segment). Its API requires a free token,
 * read server-side from TELRAAM_API_KEY (the AirNow/FIRMS env-key
 * precedent); NO account is created by this code. Without the token
 * the source reports a clean not-configured envelope.
 *
 * Coverage honesty: the coverage check could NOT enumerate local
 * segments — `GET /v1/segments/all` returns 403 without a token
 * (verified live 2026-12-14), and Telraam's deployment is Europe-first
 * (Belgium-centred), so the number of segments within 75 km of Cape
 * May County is unverifiable keyless and plausibly zero. Two further
 * reasons there is no layer yet: Telraam segments are street
 * polylines, not point features, so the point-based local layer
 * plumbing does not fit them; and a layer must never ship empty on a
 * guess. If a token is configured and segments turn out to exist in
 * the county box, this provider already surfaces them (centroid
 * features + per-mode totals in the conditions summary) and a
 * line-capable layer becomes a small follow-up.
 */
import { createSource, fetchJson, inBox, num } from './core.js';

const SEGMENTS_URL = 'https://telraam-api.net/v1/segments/all';

export function telraamApiKey(env = process.env) {
  return String(env?.TELRAAM_API_KEY || '').trim();
}

function segmentCentroid(feature) {
  const coords = feature?.geometry?.coordinates;
  if (!Array.isArray(coords) || !coords.length) return null;
  let lat = 0;
  let lon = 0;
  let n = 0;
  for (const pair of coords) {
    const cLon = num(pair?.[0]);
    const cLat = num(pair?.[1]);
    if (cLat == null || cLon == null) continue;
    lat += cLat;
    lon += cLon;
    n += 1;
  }
  if (!n) return null;
  return { lat: lat / n, lon: lon / n };
}

function segmentRecord(feature) {
  const centroid = segmentCentroid(feature);
  if (!centroid) return null;
  const props = feature?.properties || {};
  const id = props.segment_id ?? props.id ?? null;
  if (id == null) return null;
  return {
    id: String(id),
    lat: Math.round(centroid.lat * 1e5) / 1e5,
    lon: Math.round(centroid.lon * 1e5) / 1e5,
    inArea: inBox(centroid.lat, centroid.lon),
    date: typeof props.date === 'string' ? props.date : null,
    counts: {
      car: num(props.car),
      bike: num(props.bike),
      pedestrian: num(props.pedestrian),
      lorry: num(props.lorry),
    },
  };
}

export function segmentFeature(rec) {
  return {
    id: `telraam:${rec.id}`,
    geometry: { type: 'Point', coordinates: [rec.lon, rec.lat] },
    title: `Telraam segment ${rec.id}`,
    kind: 'traffic-count-segment',
    status: 'observed',
    observedAt: rec.date,
    reading: { ...rec.counts },
  };
}

/**
 * Reduce a Telraam segments/all payload to in-area segment records
 * and per-mode totals. Accepts the documented FeatureCollection shape
 * (or a bare array). Segments outside the South Jersey box are counted
 * in the total but excluded from the area results.
 */
export function parseTelraamSegments(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.features)
      ? payload.features
      : [];
  const records = list.map(segmentRecord).filter(Boolean);
  const inArea = records.filter((r) => r.inArea);
  const totals = { car: 0, bike: 0, pedestrian: 0, lorry: 0 };
  let newest = null;
  for (const rec of inArea) {
    for (const mode of Object.keys(totals)) {
      if (rec.counts[mode] != null) totals[mode] += rec.counts[mode];
    }
    if (rec.date && (!newest || rec.date > newest)) newest = rec.date;
  }
  return {
    features: inArea.map(segmentFeature),
    summary: {
      configured: true,
      segmentsTotal: records.length,
      segmentsInArea: inArea.length,
      totals,
      newestSnapshot: newest,
    },
  };
}

export function notConfiguredResult() {
  return {
    status: 'unavailable',
    note: 'Telraam is not configured: a free TELRAAM_API_KEY on the server enables traffic counts (sign up at telraam.net — the token is William’s to create; no account is made by this code). Local segment coverage is unverifiable without one: the API returns 403 keyless and the network is Europe-first.',
    features: [],
    summary: {
      configured: false,
      segmentsTotal: 0,
      segmentsInArea: 0,
      totals: { car: 0, bike: 0, pedestrian: 0, lorry: 0 },
      newestSnapshot: null,
    },
  };
}

async function load() {
  const key = telraamApiKey();
  if (!key) return notConfiguredResult();
  const payload = await fetchJson(SEGMENTS_URL, {
    headers: { 'X-Api-Key': key },
  });
  const { features, summary } = parseTelraamSegments(payload);
  return {
    features,
    note: summary.segmentsInArea
      ? `Telraam segments reporting inside the county box; counts are per-segment latest hourly snapshots from citizen window sensors — indicative, not official traffic counts.`
      : 'Telraam returned no segments inside the Cape May County box — the network has no verified local coverage.',
    summary,
  };
}

export const telraam = createSource({
  name: 'telraam',
  source: {
    name: 'Telraam',
    url: 'https://telraam.net/',
    license:
      'Telraam open data via the Telraam API (free token); credit Telraam',
  },
  ttlMs: 30 * 60e3,
  staleAfterMs: 2 * 60 * 60e3,
  load,
});
