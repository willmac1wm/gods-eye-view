/**
 * Rutgers NJ Weather Network (NJWxNet) mesonet stations in Cape May County.
 *
 * Access (verified live 2026-12-13): the NJWxNet site's own map is fed by
 * public, keyless JSON exports on njweather.org —
 *   GET https://www.njweather.org/export/maps/maplayers.json
 *     -> maplayers.geojson[0] is the newest 5-minute statewide snapshot
 *   GET https://www.njweather.org/export/maps/geojson/<that path>
 *     -> GeoJSON FeatureCollection, one feature per station, values as
 *        strings in US units (°F, mph, inHg, inches), `ob_date` in
 *        America/New_York local time with no offset.
 * The network polls its stations every 5 minutes, so this source uses a
 * 5-minute TTL. No key, no account, $0.
 *
 * Terms (checked 2026-12-13): njweather.org / climate.rutgers.edu publish
 * the data for public use and carry no restrictive data-use terms on the
 * site; the source catalog records NJWxNet data as usable with credit.
 * Every envelope and feature credits "Rutgers NJWxNet" — keep it.
 *
 * Station ids are the network's own, taken from each feature's `link`
 * (https://www.njweather.org/station/<id>) in the live station list —
 * never guessed:
 *   148  Cape May Court House Mesonet
 *   261  West Cape May Mesonet
 *   296  Woodbine Mesonet
 * A station is matched on BOTH its id and its published name, so a future
 * id reuse cannot silently swap in a different station.
 */
import { createSource, fetchJson, num } from './core.js';

const EXPORT_BASE = 'https://www.njweather.org/export/maps';
const STATIONS = [
  { id: '148', name: 'Cape May Court House' },
  { id: '261', name: 'West Cape May' },
  { id: '296', name: 'Woodbine' },
];
const OBS_STALE_MS = 30 * 60e3;

const nyFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Offset (ms) of America/New_York from UTC at a UTC instant. */
function nyOffsetMs(utcMs) {
  const parts = Object.fromEntries(
    nyFormat
      .formatToParts(new Date(utcMs))
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, Number(p.value)]),
  );
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour % 24,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * NJWxNet `ob_date` ("2026-12-13T09:50:00") is New York local time with no
 * offset. Convert to an ISO UTC instant (two passes, so a DST transition
 * between the guess and the answer cannot skew the result).
 */
export function nyLocalToIso(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(
    String(value || ''),
  );
  if (!m) return null;
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  let utc = naive - nyOffsetMs(naive);
  utc = naive - nyOffsetMs(utc);
  return new Date(utc).toISOString();
}

function stationIdOf(link) {
  const m = /\/station\/(\d+)\/?$/.exec(String(link || ''));
  return m ? m[1] : null;
}

/**
 * The three in-county stations out of one NJWxNet GeoJSON snapshot.
 * `now` is injectable for tests. Pure: no network, no clock of its own.
 */
export function parseMesonetStations(geojson, now = Date.now()) {
  const features = [];
  for (const f of geojson?.features || []) {
    const p = f?.properties || {};
    const id = stationIdOf(p.link);
    const wanted = STATIONS.find((s) => s.id === id);
    if (!wanted || String(p.name || '').trim() !== wanted.name) continue;
    const [lon, lat] = f?.geometry?.coordinates || [];
    if (num(lat) === null || num(lon) === null) continue;
    const observedAt = nyLocalToIso(p.ob_date);
    const age = observedAt ? now - Date.parse(observedAt) : Infinity;
    const reporting = age <= OBS_STALE_MS;
    const reading = {
      tempF: num(p.temperature),
      dewpointF: num(p.dewpoint),
      humidityPct: num(p.relhumid),
      pressureInHg: num(p.pressure),
      windDirDeg: num(p.winddir),
      windMph: num(p.windsp),
      windAvgMph: num(p.windspavg_5min),
      gustMph: num(p.windspmax_5min),
      precip1hIn: num(p.precip_1hour),
      precip24hIn: num(p.precip_24hour),
    };
    const title = `${wanted.name} Mesonet`;
    features.push({
      id: `njwxnet:${id}`,
      kind: 'mesonet-station',
      geometry: { type: 'Point', lat: num(lat), lon: num(lon) },
      title,
      stationId: id,
      network: 'Rutgers NJWxNet',
      status: reporting ? 'observed' : 'not-reporting',
      observedAt,
      reading,
      color: reporting ? '#ffd43b' : '#6b7785',
      label: reporting
        ? `${wanted.name}${reading.tempF !== null ? ` ${reading.tempF}°F` : ''}${reading.gustMph !== null ? ` · gust ${reading.gustMph} mph` : reading.windMph !== null ? ` · wind ${reading.windMph} mph` : ''}`
        : `${title} · not reporting`,
      link: String(p.link),
    });
  }
  // Keep the county order stable regardless of snapshot ordering.
  features.sort(
    (a, b) =>
      STATIONS.findIndex((s) => s.id === a.stationId) -
      STATIONS.findIndex((s) => s.id === b.stationId),
  );
  return features;
}

async function load() {
  const index = await fetchJson(`${EXPORT_BASE}/maplayers.json`);
  const latest = index?.maplayers?.geojson?.[0];
  if (!latest) throw new Error('NJWxNet map index lists no GeoJSON snapshot');
  const geojson = await fetchJson(`${EXPORT_BASE}/geojson/${latest}`);
  const features = parseMesonetStations(geojson);
  if (!features.length)
    throw new Error('No Cape May County NJWxNet stations in the snapshot');
  const gustiest = features
    .filter((f) => f.status === 'observed' && f.reading.gustMph !== null)
    .sort((a, b) => b.reading.gustMph - a.reading.gustMph)[0];
  return {
    features,
    summary: {
      stations: features.length,
      reporting: features.filter((f) => f.status === 'observed').length,
      maxGust: gustiest
        ? {
            id: gustiest.id,
            title: gustiest.title,
            gustMph: gustiest.reading.gustMph,
            at: gustiest.observedAt,
          }
        : null,
    },
  };
}

export const mesonet = createSource({
  name: 'mesonet',
  source: {
    name: 'Rutgers NJWxNet (Rutgers New Jersey Weather Network)',
    url: 'https://www.njweather.org/',
    license: 'Public data — credit Rutgers NJWxNet',
  },
  ttlMs: 5 * 60e3,
  staleAfterMs: 15 * 60e3,
  load,
});
