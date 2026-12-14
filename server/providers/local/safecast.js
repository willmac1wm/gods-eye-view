/**
 * Safecast radiation baseline for the Cape May County local-conditions
 * summary — BACKGROUND ONLY, deliberately no map layer.
 *
 * Safecast is a citizen radiation-measurement network with an open,
 * keyless API. Coverage checked live 2026-12-14: there is NO Safecast
 * sensor anywhere near Cape May County. The nearest measurement within
 * a 200 km pull is ~180 km away near Alexandria, VA, and dates from a
 * July 2017 mobile survey; the newest measurement within 500 km dates
 * from 2019. So this source never presents a "current local radiation"
 * value — it publishes the nearest historical measurement as a labelled
 * baseline (value, distance, capture date) so the conditions summary
 * can say, truthfully, what the closest Safecast evidence is and how
 * old it is. Current radiation monitoring is the Radiation layer
 * (EPA RadNet + Safecast devices) elsewhere in the app.
 */
import { createSource, fetchJson, num } from './core.js';

export const SAFECAST_CENTER = Object.freeze({ lat: 39.15, lon: -74.85 });
export const SAFECAST_PULL_RADIUS_M = 200_000;

const MEASUREMENTS_URL =
  'https://api.safecast.org/measurements.json' +
  `?latitude=${SAFECAST_CENTER.lat}&longitude=${SAFECAST_CENTER.lon}` +
  `&distance=${SAFECAST_PULL_RADIUS_M}`;

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function measurement(row, now) {
  const lat = num(row?.latitude);
  const lon = num(row?.longitude);
  const value = num(row?.value);
  const capturedMs = Date.parse(row?.captured_at || '');
  if (
    lat == null ||
    lon == null ||
    value == null ||
    !Number.isFinite(capturedMs)
  )
    return null;
  const ageDays = Math.max(0, Math.floor((now - capturedMs) / 86_400_000));
  return {
    id: row.id ?? null,
    value,
    unit: typeof row.unit === 'string' && row.unit ? row.unit : 'cpm',
    capturedAt: new Date(capturedMs).toISOString(),
    lat: Math.round(lat * 1e5) / 1e5,
    lon: Math.round(lon * 1e5) / 1e5,
    distanceKm:
      Math.round(
        haversineKm(SAFECAST_CENTER.lat, SAFECAST_CENTER.lon, lat, lon) * 10,
      ) / 10,
    ageDays,
    historical: ageDays > 365,
  };
}

/**
 * Reduce a Safecast measurements page to the baseline facts: the
 * nearest measurement to the county centre and the newest one in the
 * pull. Malformed rows are skipped, never guessed at.
 */
export function parseSafecastMeasurements(rows, now = Date.now()) {
  const parsed = (Array.isArray(rows) ? rows : [])
    .map((row) => measurement(row, now))
    .filter(Boolean);
  let nearest = null;
  let newest = null;
  for (const m of parsed) {
    if (!nearest || m.distanceKm < nearest.distanceKm) nearest = m;
    if (!newest || m.capturedAt > newest.capturedAt) newest = m;
  }
  return { nearest, newest, count: parsed.length };
}

function baselineFeature(m) {
  return {
    id: `safecast:${m.id ?? 'unknown'}`,
    geometry: { type: 'Point', coordinates: [m.lon, m.lat] },
    title: `Safecast baseline — ${m.value} ${m.unit} (${m.capturedAt.slice(0, 10)})`,
    kind: 'radiation-baseline',
    status: 'historical',
    observedAt: m.capturedAt,
    reading: {
      value: m.value,
      unit: m.unit,
      distanceKm: m.distanceKm,
      ageDays: m.ageDays,
    },
  };
}

async function load() {
  const rows = await fetchJson(MEASUREMENTS_URL);
  const { nearest, newest, count } = parseSafecastMeasurements(rows);
  return {
    features: nearest ? [baselineFeature(nearest)] : [],
    note: nearest
      ? `No current Safecast coverage near Cape May County: the nearest measurement in the 200 km pull is ${nearest.distanceKm} km away and dates from ${nearest.capturedAt.slice(0, 10)} (a 2017 mobile survey near Alexandria, VA). Historical baseline only — not a current reading.`
      : 'Safecast returned no measurements within 200 km of Cape May County.',
    summary: {
      pullRadiusKm: SAFECAST_PULL_RADIUS_M / 1000,
      measurementsInPull: count,
      nearest,
      newest,
    },
  };
}

export const safecast = createSource({
  name: 'safecast',
  source: {
    name: 'Safecast',
    url: 'https://safecast.org/',
    license: 'Open data (CC0) — credit Safecast',
  },
  ttlMs: 30 * 60e3,
  staleAfterMs: 2 * 60 * 60e3,
  load,
});
