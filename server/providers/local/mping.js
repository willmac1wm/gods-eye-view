/**
 * mPING — NOAA/NSSL crowd-sourced weather reports (precipitation type,
 * hail, wind damage, flooding) for Cape May County / South Jersey.
 *
 * DISPLAY / MONITORING USE ONLY. Redistribution terms are UNVERIFIED with
 * NSSL (see MPING_TERMS_FLAG below and DATA_SOURCES.md): this source mirrors
 * what the public mPING display itself shows, for monitoring in the Local
 * panel. It is NOT a licensed or redistributable feed, and no code here may
 * describe it as one.
 *
 * How the public display gets its data (verified live 2026-12-13): the
 * display page at https://mping.ou.edu/display/ loads
 * /static/mping/js/display.js, which polls the display's own GeoJSON
 * endpoint, GET https://mping.ou.edu/mping/api/v2/reports.geojson
 * (plus /mping/api/v2/menu for the category legend). The reports endpoint
 * answers 401 to a bare request: it requires the anonymous session cookie
 * the display page itself sets on visit — no account, no key, no login.
 * This source performs exactly that handshake (GET the display page, keep
 * its session cookie, GET the GeoJSON) at the display's own cadence class
 * (the display refreshes every 5 minutes; this source caches for 5).
 *
 * The endpoint returns a national rolling window (about the last 4 hours;
 * 77 reports on 2026-12-13, none in New Jersey that day — county density is
 * thin on a quiet day and real during storms). Reports are filtered here to
 * the South Jersey box; Test/None placeholder categories are dropped.
 */
import { createSource, inBox, num, SOUTH_JERSEY_BBOX, UA } from './core.js';

export const MPING_TERMS_FLAG =
  'Redistribution terms are UNVERIFIED with NSSL — monitoring/display use only. This is not a licensed or redistributable feed.';

export const MPING_DISPLAY_URL = 'https://mping.ou.edu/display/';
const MPING_REPORTS_URL = 'https://mping.ou.edu/mping/api/v2/reports.geojson';
const MAX_AGE_MS = 6 * 3600e3;

const CATEGORY_COLOR = {
  Flood: '#38bdf8',
  Hail: '#e879f9',
  'Storm Damage': '#ff9f1a',
  Tornado: '#ff3b3b',
  'Rain/Snow': '#4cc9f0',
  'Winter Weather Impacts': '#a5b4fc',
  'Reduced Visibility': '#ffd43b',
};
const SKIP_CATEGORIES = new Set(['Test', 'None']);

/**
 * Map one mPING GeoJSON payload (the display endpoint's own shape) to local
 * features inside `box`. Pure; exported for tests.
 */
export function normalizeMpingReports(
  geojson,
  { box = SOUTH_JERSEY_BBOX, now = Date.now() } = {},
) {
  const features = [];
  for (const f of geojson?.features || []) {
    const coords = f?.geometry?.coordinates;
    const lon = num(coords?.[0]);
    const lat = num(coords?.[1]);
    if (lat === null || lon === null || !inBox(lat, lon, box)) continue;
    const p = f.properties || {};
    const category = String(p.category || '');
    if (SKIP_CATEGORIES.has(category)) continue;
    const description = String(p.description || '');
    if (!description || description === 'NULL') continue;
    const obtime = p.obtime ? new Date(p.obtime).toISOString() : null;
    if (!obtime) continue;
    const age = now - Date.parse(obtime);
    if (age < -5 * 60e3 || age > MAX_AGE_MS) continue;
    features.push({
      id: `mping:${f.id ?? `${lat},${lon},${obtime}`}`,
      kind: 'mping-report',
      geometry: { type: 'Point', lat, lon },
      title: `${category}: ${description}`,
      category,
      description,
      descriptionId: p.description_id ?? null,
      // Crowd-sourced and unconfirmed by definition; never shown as verified.
      status: 'unverified',
      observedAt: obtime,
      color: CATEGORY_COLOR[category] || '#8aa4b8',
      label: `mPING · ${description}`,
      link: MPING_DISPLAY_URL,
      terms: MPING_TERMS_FLAG,
    });
  }
  return features.sort((a, b) => b.observedAt.localeCompare(a.observedAt));
}

/**
 * The display's own data path: anonymous session cookie from the display
 * page, then its GeoJSON endpoint. No account, key or credentials exist in
 * this flow. `fetchImpl` is injectable for tests.
 */
export async function fetchMpingGeoJson(fetchImpl = fetch) {
  const page = await fetchImpl(MPING_DISPLAY_URL, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(20000),
  });
  if (!page.ok) throw new Error(`HTTP ${page.status} from mping.ou.edu`);
  const cookies = (
    typeof page.headers.getSetCookie === 'function'
      ? page.headers.getSetCookie()
      : [page.headers.get('set-cookie')].filter(Boolean)
  )
    .map((c) => c.split(';')[0])
    .filter(Boolean)
    .join('; ');
  const res = await fetchImpl(MPING_REPORTS_URL, {
    headers: {
      'User-Agent': UA,
      // The endpoint's content negotiation 406s on Accept: application/json;
      // it serves application/vnd.geo+json (what the display itself gets).
      Accept: 'application/vnd.geo+json',
      ...(cookies ? { Cookie: cookies } : {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from mping.ou.edu`);
  return res.json();
}

async function load() {
  const geojson = await fetchMpingGeoJson();
  const features = normalizeMpingReports(geojson);
  return {
    features,
    note: MPING_TERMS_FLAG,
    summary: {
      reports: features.length,
      terms: MPING_TERMS_FLAG,
      categories: [...new Set(features.map((f) => f.category))],
    },
  };
}

export const mpingReports = createSource({
  name: 'mping-reports',
  source: {
    name: 'NOAA/NSSL mPING (crowd-sourced weather reports) — monitoring/display only',
    url: MPING_DISPLAY_URL,
    license: MPING_TERMS_FLAG,
  },
  ttlMs: 5 * 60e3,
  staleAfterMs: 30 * 60e3,
  load,
});
