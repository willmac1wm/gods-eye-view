/**
 * eBird bird sightings for Cape May County — a local-conditions panel
 * feed ("birds being seen around the county") plus a map layer of
 * NOTABLE sighting points.
 *
 * Cape May is one of North America's premier birding locations, so
 * unlike the citizen-sensor sources this one is expected to have real
 * local coverage in season. It cannot be live-verified from here:
 * the eBird API v2 requires a free API key, read server-side from
 * EBIRD_API_KEY (the AirNow/FIRMS env-key precedent). NO account is
 * created by this code. Without the key the source reports a clean
 * not-configured envelope — no fetch is attempted, no data is faked —
 * and the layer simply has nothing to show. With the key, two geo
 * endpoints are polled (recent observations + notable sightings,
 * 50 km around the county centre, 14-day window): recent observations
 * feed the panel summary (species count + sample), notable sightings
 * become the map features.
 *
 * The key is sent as the X-eBirdApiToken header only — never in a URL,
 * never in the envelope, never logged.
 */
import { createSource, fetchJson } from './core.js';

export const EBIRD_CENTER = Object.freeze({ lat: 39.15, lon: -74.85 });
export const EBIRD_RADIUS_KM = 50;
export const EBIRD_WINDOW_DAYS = 14;

const API_BASE = 'https://api.ebird.org/v2/data/obs/geo';
const RECENT_URL =
  `${API_BASE}/recent?lat=${EBIRD_CENTER.lat}&lng=${EBIRD_CENTER.lon}` +
  `&dist=${EBIRD_RADIUS_KM}&back=${EBIRD_WINDOW_DAYS}&maxResults=300`;
const NOTABLE_URL =
  `${API_BASE}/recent/notable?lat=${EBIRD_CENTER.lat}&lng=${EBIRD_CENTER.lon}` +
  `&dist=${EBIRD_RADIUS_KM}&back=${EBIRD_WINDOW_DAYS}&maxResults=100&detail=simple`;

export function ebirdApiKey(env = process.env) {
  return String(env?.EBIRD_API_KEY || '').trim();
}

function obsTime(row) {
  // eBird obsDt is "YYYY-MM-DD HH:MM" local time at the location (no
  // offset published). Pass it through verbatim rather than inventing
  // a timezone conversion.
  return typeof row?.obsDt === 'string' && row.obsDt ? row.obsDt : null;
}

function baseRecord(row) {
  const lat = Number(row?.lat);
  const lng = Number(row?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (typeof row?.comName !== 'string' || !row.comName) return null;
  return {
    speciesCode: typeof row.speciesCode === 'string' ? row.speciesCode : null,
    comName: row.comName,
    sciName: typeof row.sciName === 'string' ? row.sciName : null,
    locName: typeof row.locName === 'string' ? row.locName : null,
    locId: typeof row.locId === 'string' ? row.locId : null,
    subId: typeof row.subId === 'string' ? row.subId : null,
    howMany: Number.isFinite(Number(row.howMany)) ? Number(row.howMany) : null,
    obsDt: obsTime(row),
    lat,
    lng,
    valid: row.obsValid !== false,
  };
}

export function notableFeature(rec) {
  return {
    id: `ebird:${rec.subId || 'obs'}:${rec.speciesCode || rec.comName}`,
    geometry: { type: 'Point', coordinates: [rec.lng, rec.lat] },
    title: rec.comName,
    kind: 'bird-sighting',
    status: rec.valid ? 'observed' : 'unverified',
    observedAt: rec.obsDt,
    link: rec.subId
      ? `https://ebird.org/checklist/${encodeURIComponent(rec.subId)}`
      : 'https://ebird.org/region/US-NJ-CM',
    sighting: {
      comName: rec.comName,
      sciName: rec.sciName,
      locName: rec.locName,
      howMany: rec.howMany,
      obsDt: rec.obsDt,
    },
  };
}

/**
 * Reduce the two eBird geo responses to map features (notable
 * sightings) and the panel summary (recent species around the county).
 * Rows without coordinates or a common name are skipped.
 */
export function parseEbirdObservations(recentRows, notableRows) {
  const recent = (Array.isArray(recentRows) ? recentRows : [])
    .map(baseRecord)
    .filter(Boolean);
  const notable = (Array.isArray(notableRows) ? notableRows : [])
    .map(baseRecord)
    .filter(Boolean);
  const species = new Map();
  for (const rec of recent) {
    const key = rec.speciesCode || rec.comName;
    if (!species.has(key)) species.set(key, rec);
  }
  return {
    features: notable.map(notableFeature),
    summary: {
      configured: true,
      radiusKm: EBIRD_RADIUS_KM,
      windowDays: EBIRD_WINDOW_DAYS,
      recentObservations: recent.length,
      recentSpecies: species.size,
      recentSample: [...species.values()].slice(0, 12).map((r) => ({
        comName: r.comName,
        sciName: r.sciName,
        locName: r.locName,
        obsDt: r.obsDt,
        howMany: r.howMany,
      })),
      notableCount: notable.length,
      notable: notable.slice(0, 10).map((r) => ({
        comName: r.comName,
        sciName: r.sciName,
        locName: r.locName,
        obsDt: r.obsDt,
        howMany: r.howMany,
      })),
    },
  };
}

export function notConfiguredResult() {
  return {
    status: 'unavailable',
    note: 'eBird is not configured: a free EBIRD_API_KEY on the server enables county bird sightings (sign up at ebird.org — the key is William’s to create; no account is made by this code).',
    features: [],
    summary: {
      configured: false,
      radiusKm: EBIRD_RADIUS_KM,
      windowDays: EBIRD_WINDOW_DAYS,
      recentObservations: 0,
      recentSpecies: 0,
      recentSample: [],
      notableCount: 0,
      notable: [],
    },
  };
}

async function load() {
  const key = ebirdApiKey();
  if (!key) return notConfiguredResult();
  const headers = { 'X-eBirdApiToken': key };
  const [recentRows, notableRows] = await Promise.all([
    fetchJson(RECENT_URL, { headers }),
    fetchJson(NOTABLE_URL, { headers }),
  ]);
  const { features, summary } = parseEbirdObservations(recentRows, notableRows);
  return {
    features,
    note: `eBird observations within ${EBIRD_RADIUS_KM} km of the county centre over the last ${EBIRD_WINDOW_DAYS} days. Sightings are birder reports — notable records may be unreviewed; treat as leads, not confirmations.`,
    summary,
  };
}

export const ebird = createSource({
  name: 'ebird',
  source: {
    name: 'eBird (Cornell Lab of Ornithology)',
    url: 'https://ebird.org/region/US-NJ-CM',
    license:
      'eBird data via the eBird API (free key); credit eBird / Cornell Lab',
  },
  ttlMs: 30 * 60e3,
  staleAfterMs: 2 * 60 * 60e3,
  load,
});
