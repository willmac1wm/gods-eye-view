/**
 * Regional air quality from OpenAQ — the official government monitors
 * around Cape May County (there is no monitor inside the county).
 *
 * OpenAQ (api.openaq.org/v3) aggregates government air-quality monitoring
 * networks worldwide. For the United States the data arrives via AirNow
 * from the state networks — here, the NJ DEP Bureau of Air Monitoring and
 * Delaware DNREC. Every value on this source is a REGIONAL reading from a
 * named monitor tens of kilometres away; nothing here is street-level and
 * no feature may be presented as conditions at a Cape May address.
 *
 * API shape (docs.openaq.org, checked 2026-12-14):
 *   GET /v3/locations?bbox=<w,s,e,n>&limit=100
 *     -> results[]: { id, name, locality, coordinates {latitude, longitude},
 *          provider {name}, owner {name}, isMonitor, isMobile,
 *          sensors[]: { id, parameter {name, units, displayName} },
 *          datetimeLast }
 *   GET /v3/locations/<id>/latest
 *     -> results[]: { sensorsId, value, datetime {utc, local} } — one row
 *        per sensor; the parameter for a row comes from the location's
 *        own sensors list.
 *
 * Auth: v3 requires a free API key in the `X-API-Key` header — a bare
 * request answers 401 (verified live 2026-12-14). The key is read from
 * the server env only (OPENAQ_API_KEY), never sent to the browser and
 * never put in a URL. Without a key this source reports a clean
 * not-configured status and fabricates nothing (the APRSFI_API_KEY /
 * EIA_API_KEY precedent). Getting the free key is William's step:
 * register at explore.openaq.org, then set OPENAQ_API_KEY in the server
 * env. Free tier: 60 requests/minute, 2,000/hour — this source makes
 * ~1 + one-per-monitor calls per 15-minute refresh.
 *
 * Coverage (the value question, answered before building): NO official
 * monitor sits inside Cape May County. The monitors in range, from
 * NJ DEP's Ambient Air Monitoring Network Assessment 2025 and DNREC's
 * 2023 network plan (distances from the county centre 39.15, -74.85;
 * live OpenAQ confirmation is pending the API key):
 *   Millville, NJ (NJ DEP)     ~34 km   ozone, PM2.5, NO2 — continuous
 *   Atlantic City, NJ (NJ DEP) ~43 km   PM2.5 — continuous
 *   Lewes, DE (DNREC)          ~46 km   ozone (seasonal)
 *   Brigantine, NJ (NJ DEP)    ~49 km   ozone, PM2.5, SO2 — continuous
 *   Dover, DE (DNREC)          ~58 km   PM2.5
 *   Ancora, NJ (NJ DEP)        ~59 km   ozone — continuous
 *   Killens Pond, DE (DNREC)   ~65 km   ozone, PM2.5
 * The query box below is drawn to include all of them.
 *
 * AQI is the US EPA index, computed here from the latest reported
 * concentration per parameter with the EPA breakpoint tables (PM2.5
 * table as revised in 2024). It is an index computed from a single
 * monitor's latest reading — labelled as such wherever it is shown.
 */
import { createSource, fetchJson, num } from './core.js';

const API_BASE = 'https://api.openaq.org/v3';

/** County centre the monitor distances are measured from. */
export const AQ_CENTRE = Object.freeze({ lat: 39.15, lon: -74.85 });

/** Query box: South Jersey + the Delaware Bay shore monitors. */
export const OPENAQ_BBOX = Object.freeze({
  west: -75.65,
  south: 38.7,
  east: -74.3,
  north: 39.75,
});

const READING_STALE_MS = 3 * 3600e3;
const PARAMETERS = ['pm25', 'pm10', 'o3', 'no2', 'so2', 'co'];
export const PARAMETER_LABEL = Object.freeze({
  pm25: 'PM2.5',
  pm10: 'PM10',
  o3: 'Ozone',
  no2: 'NO2',
  so2: 'SO2',
  co: 'CO',
});

export const OPENAQ_NOT_CONFIGURED_NOTE =
  'OpenAQ is not configured: no OPENAQ_API_KEY in the server env. A free key (register at explore.openaq.org) turns this source on; until then there is no air-quality data to show and none is estimated.';

export function openAqApiKey(env = process.env) {
  return String(env?.OPENAQ_API_KEY || '').trim();
}

function haversineKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dp = rad(b.lat - a.lat);
  const dl = rad(b.lon - a.lon);
  const h =
    Math.sin(dp / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dl / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// --- US EPA AQI -----------------------------------------------------------

const CATEGORIES = [
  { max: 50, label: 'Good', color: '#00e400' },
  { max: 100, label: 'Moderate', color: '#ffd43b' },
  { max: 150, label: 'Unhealthy for sensitive groups', color: '#ff9f1a' },
  { max: 200, label: 'Unhealthy', color: '#ff3b3b' },
  { max: 300, label: 'Very unhealthy', color: '#c77dff' },
  { max: Infinity, label: 'Hazardous', color: '#9e2a2b' },
];

export function aqiCategory(aqi) {
  if (aqi === null || aqi === undefined) return null;
  return CATEGORIES.find((c) => aqi <= c.max) || null;
}

// Breakpoint rows: [lowConc, highConc, lowAqi, highAqi]. Concentrations in
// the canonical unit per parameter (µg/m³ for particles, ppb for the
// gases, ppm for CO), truncated to the table's precision before lookup,
// per EPA practice. Ozone rows are the 8-hour table to 200 ppb, with the
// 1-hour table's tail above that (a range NJ monitors effectively never
// reach). SO2 rows are the 1-hour table to 304 ppb, with the 24-hour
// table's tail above it.
const BREAKPOINTS = {
  pm25: {
    canonical: 'µg/m³',
    truncate: (v) => Math.floor(v * 10) / 10,
    rows: [
      [0.0, 9.0, 0, 50],
      [9.1, 35.4, 51, 100],
      [35.5, 55.4, 101, 150],
      [55.5, 125.4, 151, 200],
      [125.5, 225.4, 201, 300],
      [225.5, 325.4, 301, 400],
      [325.5, 500.4, 401, 500],
    ],
  },
  pm10: {
    canonical: 'µg/m³',
    truncate: (v) => Math.floor(v),
    rows: [
      [0, 54, 0, 50],
      [55, 154, 51, 100],
      [155, 254, 101, 150],
      [255, 354, 151, 200],
      [355, 424, 201, 300],
      [425, 504, 301, 400],
      [505, 604, 401, 500],
    ],
  },
  o3: {
    canonical: 'ppb',
    truncate: (v) => Math.floor(v),
    rows: [
      [0, 54, 0, 50],
      [55, 70, 51, 100],
      [71, 85, 101, 150],
      [86, 105, 151, 200],
      [106, 200, 201, 300],
      [205, 404, 301, 400],
      [405, 604, 401, 500],
    ],
  },
  no2: {
    canonical: 'ppb',
    truncate: (v) => Math.floor(v),
    rows: [
      [0, 53, 0, 50],
      [54, 100, 51, 100],
      [101, 360, 101, 150],
      [361, 649, 151, 200],
      [650, 1249, 201, 300],
      [1250, 2049, 301, 400],
      [2050, 3049, 401, 500],
    ],
  },
  so2: {
    canonical: 'ppb',
    truncate: (v) => Math.floor(v),
    rows: [
      [0, 35, 0, 50],
      [36, 75, 51, 100],
      [76, 185, 101, 150],
      [186, 304, 151, 200],
      [305, 604, 201, 300],
      [605, 804, 301, 400],
      [805, 1004, 401, 500],
    ],
  },
  co: {
    canonical: 'ppm',
    truncate: (v) => Math.floor(v * 10) / 10,
    rows: [
      [0.0, 4.4, 0, 50],
      [4.5, 9.4, 51, 100],
      [9.5, 12.4, 101, 150],
      [12.5, 15.4, 151, 200],
      [15.5, 30.4, 201, 300],
      [30.5, 40.4, 301, 400],
      [40.5, 50.4, 401, 500],
    ],
  },
};

// Molecular weights for µg/m³ <-> ppb conversion (24.45 L molar volume
// at 25 °C / 1 atm, the EPA convention).
const MOLAR_WEIGHT = { o3: 48.0, no2: 46.01, so2: 64.07, co: 28.01 };

/** Convert a reported concentration to the parameter's canonical unit. */
export function toCanonicalUnits(parameter, value, units) {
  const v = num(value);
  if (v === null) return null;
  const u = String(units || '').toLowerCase();
  if (parameter === 'pm25' || parameter === 'pm10') {
    if (u === 'mg/m³' || u === 'mg/m3') return v * 1000;
    return v; // µg/m³ as reported
  }
  if (parameter === 'co') {
    if (u === 'ppm' || u === 'parts per million') return v;
    if (u === 'ppb') return v / 1000;
    if (u === 'µg/m³' || u === 'ug/m3' || u === 'mg/m³' || u === 'mg/m3') {
      const ugm3 = u.startsWith('mg') ? v * 1000 : v;
      return (ugm3 * 24.45) / MOLAR_WEIGHT.co / 1000;
    }
    return v;
  }
  // o3 / no2 / so2: canonical ppb.
  if (u === 'ppb' || u === 'parts per billion') return v;
  if (u === 'ppm') return v * 1000;
  if (u === 'µg/m³' || u === 'ug/m3' || u === 'mg/m³' || u === 'mg/m3') {
    const ugm3 = u.startsWith('mg') ? v * 1000 : v;
    return (ugm3 * 24.45) / MOLAR_WEIGHT[parameter];
  }
  return v;
}

/** US EPA AQI for one parameter reading, or null when it cannot be read. */
export function aqiForParameter(parameter, value, units) {
  const table = BREAKPOINTS[parameter];
  if (!table) return null;
  const canonical = toCanonicalUnits(parameter, value, units);
  if (canonical === null || canonical < 0) return null;
  const c = table.truncate(canonical);
  for (const [cLo, cHi, aLo, aHi] of table.rows) {
    if (c <= cHi)
      return Math.round(((aHi - aLo) / (cHi - cLo)) * (c - cLo) + aLo);
  }
  return 500;
}

// --- OpenAQ v3 shaping (pure; unit-tested) --------------------------------

/**
 * The government monitors out of one /v3/locations payload: reference
 * monitors only (OpenAQ's isMonitor flag, or the AirNow provider that
 * carries the US government networks), inside the query box, de-duped,
 * nearest first. Low-cost sensor networks are deliberately excluded —
 * this source is the official record, not a crowd map.
 */
export function selectOpenAqLocations(payload, centre = AQ_CENTRE) {
  const seen = new Set();
  const locations = [];
  for (const loc of payload?.results || []) {
    const lat = num(loc?.coordinates?.latitude);
    const lon = num(loc?.coordinates?.longitude);
    if (lat === null || lon === null) continue;
    if (
      lat < OPENAQ_BBOX.south ||
      lat > OPENAQ_BBOX.north ||
      lon < OPENAQ_BBOX.west ||
      lon > OPENAQ_BBOX.east
    )
      continue;
    const provider = String(loc?.provider?.name || '');
    if (!(loc?.isMonitor === true || /airnow/i.test(provider))) continue;
    if (loc?.isMobile === true) continue;
    const id = num(loc?.id);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    const sensors = new Map();
    for (const s of loc?.sensors || []) {
      const paramName = String(s?.parameter?.name || '').toLowerCase();
      const sensorId = num(s?.id);
      if (!PARAMETERS.includes(paramName) || sensorId === null) continue;
      sensors.set(sensorId, {
        parameter: paramName,
        units: String(s?.parameter?.units || ''),
      });
    }
    locations.push({
      id,
      name: String(loc?.name || `Monitor ${id}`),
      locality: loc?.locality ? String(loc.locality) : null,
      lat,
      lon,
      provider: provider || null,
      owner: loc?.owner?.name ? String(loc.owner.name) : null,
      distanceKm: Math.round(haversineKm(centre, { lat, lon })),
      sensors,
    });
  }
  locations.sort((a, b) => a.distanceKm - b.distanceKm);
  return locations;
}

/**
 * Join selected locations with their /v3/locations/<id>/latest payloads
 * into local features. `latestById` maps location id -> latest payload
 * (or null when that call failed). `now` is injectable for tests.
 */
export function shapeOpenAqFeatures(locations, latestById, now = Date.now()) {
  const features = [];
  for (const loc of locations || []) {
    const payload = latestById?.get ? latestById.get(loc.id) : null;
    const readings = {};
    let newestMs = null;
    for (const row of payload?.results || []) {
      const sensor = loc.sensors.get(num(row?.sensorsId));
      if (!sensor) continue;
      const value = num(row?.value);
      if (value === null) continue;
      const at = row?.datetime?.utc ? Date.parse(row.datetime.utc) : NaN;
      const existing = readings[sensor.parameter];
      if (existing && Number.isFinite(at) && Date.parse(existing.at) > at)
        continue;
      readings[sensor.parameter] = {
        value,
        units: sensor.units || BREAKPOINTS[sensor.parameter].canonical,
        at: Number.isFinite(at) ? new Date(at).toISOString() : null,
        aqi: aqiForParameter(sensor.parameter, value, sensor.units),
      };
      if (Number.isFinite(at) && (newestMs === null || at > newestMs))
        newestMs = at;
    }
    const observedAt =
      newestMs === null ? null : new Date(newestMs).toISOString();
    const reporting = newestMs !== null && now - newestMs <= READING_STALE_MS;
    let aqi = null;
    let aqiParameter = null;
    for (const [param, r] of Object.entries(readings)) {
      if (r.aqi !== null && (aqi === null || r.aqi > aqi)) {
        aqi = r.aqi;
        aqiParameter = param;
      }
    }
    const category = aqiCategory(aqi);
    const title = loc.name;
    features.push({
      id: `openaq:${loc.id}`,
      kind: 'air-quality-monitor',
      geometry: { type: 'Point', lat: loc.lat, lon: loc.lon },
      title,
      locality: loc.locality,
      provider: loc.provider,
      operator: loc.owner,
      distanceKm: loc.distanceKm,
      regional: true,
      status: reporting ? 'observed' : 'not-reporting',
      observedAt,
      readings,
      aqi: reporting ? aqi : null,
      aqiCategory: reporting && category ? category.label : null,
      aqiParameter: reporting ? aqiParameter : null,
      color: reporting && category ? category.color : '#6b7785',
      label: reporting
        ? aqi !== null
          ? `${title} · AQI ${aqi} ${category.label} (${PARAMETER_LABEL[aqiParameter]}) · ${loc.distanceKm} km`
          : `${title} · reporting · ${loc.distanceKm} km`
        : `${title} · not reporting · ${loc.distanceKm} km`,
      link: 'https://openaq.org/',
    });
  }
  return features;
}

/** The conditions summary: nearest monitor + worst current AQI. */
export function summarizeOpenAq(features) {
  const reporting = (features || []).filter((f) => f.status === 'observed');
  const withAqi = reporting.filter((f) => f.aqi !== null);
  const worst = withAqi.length
    ? withAqi.reduce((a, b) => (b.aqi > a.aqi ? b : a))
    : null;
  const brief = (f) =>
    f
      ? {
          id: f.id,
          title: f.title,
          distanceKm: f.distanceKm,
          aqi: f.aqi,
          aqiCategory: f.aqiCategory,
          aqiParameter: f.aqiParameter,
          observedAt: f.observedAt,
        }
      : null;
  return {
    monitors: (features || []).length,
    reporting: reporting.length,
    regional: true,
    nearest: brief((features || [])[0] || null),
    worst: brief(worst),
  };
}

function emptySummary() {
  return {
    monitors: 0,
    reporting: 0,
    regional: true,
    nearest: null,
    worst: null,
  };
}

/**
 * One refresh. Injectable fetch/clock for tests. With no API key this
 * returns the not-configured result without touching the network.
 */
export async function fetchOpenAqAirQuality({
  apiKey,
  fetchJsonImpl = fetchJson,
  now = Date.now(),
} = {}) {
  if (!apiKey) {
    return {
      features: [],
      status: 'unavailable',
      note: OPENAQ_NOT_CONFIGURED_NOTE,
      summary: emptySummary(),
    };
  }
  const headers = { 'X-API-Key': apiKey };
  const bbox = `${OPENAQ_BBOX.west},${OPENAQ_BBOX.south},${OPENAQ_BBOX.east},${OPENAQ_BBOX.north}`;
  const locationsPayload = await fetchJsonImpl(
    `${API_BASE}/locations?bbox=${bbox}&limit=100`,
    { headers },
  );
  const locations = selectOpenAqLocations(locationsPayload);
  if (!locations.length)
    throw new Error('OpenAQ lists no government monitors in the region box');
  const latestById = new Map();
  await Promise.all(
    locations.map(async (loc) => {
      try {
        latestById.set(
          loc.id,
          await fetchJsonImpl(`${API_BASE}/locations/${loc.id}/latest`, {
            headers,
          }),
        );
      } catch {
        latestById.set(loc.id, null);
      }
    }),
  );
  const features = shapeOpenAqFeatures(locations, latestById, now);
  return { features, summary: summarizeOpenAq(features) };
}

async function load() {
  return fetchOpenAqAirQuality({ apiKey: openAqApiKey() });
}

export const airQuality = createSource({
  name: 'air-quality-monitors',
  source: {
    name: 'OpenAQ — government air-quality monitors (AirNow: NJ DEP, DNREC)',
    url: 'https://openaq.org/',
    license:
      'OpenAQ aggregation of U.S. government monitoring data (public domain at origin) — credit OpenAQ and the originating network (NJ DEP Bureau of Air Monitoring, Delaware DNREC via AirNow)',
  },
  ttlMs: 15 * 60e3,
  staleAfterMs: 45 * 60e3,
  load,
});
