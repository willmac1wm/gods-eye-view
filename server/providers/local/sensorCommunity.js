/**
 * Sensor.Community (formerly Luftdaten) citizen air-quality sensors.
 *
 * Access (verified live 2026-12-14): the project's open data API is
 * fully public — no key, no account, $0:
 *   GET https://data.sensor.community/airrohr/v1/filter/area=<lat>,<lon>,<km>
 *     -> a JSON array of recent measurement rows (one row per sensor
 *        per sample; a physical station usually carries two sensors —
 *        a particulate sensor (SDS011 / PMS5003) reporting P1 = PM10
 *        and P2 = PM2.5 in µg/m³, and a weather sensor (BME280 /
 *        BMP280) reporting temperature °C, humidity % and pressure Pa).
 *        Timestamps are UTC ("2026-12-14 20:45:01"). The endpoint only
 *        returns sensors that reported in the last few minutes.
 *
 * COVERAGE (checked live 2026-12-14, the deciding fact for this
 * source's shape): within 75 km of Cape May County the API returns
 * ZERO sensors — and zero within ~175 km. The nearest reporting
 * station in the live pull was 179 km away (Long Island, NY), then
 * two in the Washington DC suburbs (~197 / ~205 km). US density on
 * this network is very thin (it is a European-first citizen network).
 * So this source ships in its honest form:
 *   - the map layer exists and populates automatically the day a
 *     sensor comes online inside the South Jersey box — today it is
 *     empty, and the envelope says so;
 *   - the local-conditions summary carries the NEAREST reporting
 *     station with its distance labelled, never implied to be local.
 * The pull radius is therefore 300 km: wide enough to always have a
 * truthful "nearest" answer, and the in-box filter (core.inBox) is
 * what decides what may appear on the county map.
 *
 * Terms: Sensor.Community data is open data (the project publishes
 * it for reuse with credit). Every envelope credits
 * "Sensor.Community". Citizen low-cost sensors are indicative, not
 * regulatory monitors — the layer record says so.
 */
import { createSource, fetchJson, inBox, num } from './core.js';

export const SC_CENTER = { lat: 39.15, lon: -74.85 };
export const SC_PULL_RADIUS_KM = 300;
const AREA_URL = `https://data.sensor.community/airrohr/v1/filter/area=${SC_CENTER.lat},${SC_CENTER.lon},${SC_PULL_RADIUS_KM}`;
const OBS_STALE_MS = 30 * 60e3;

export function haversineKm(lat1, lon1, lat2, lon2) {
  const r = 6371;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

/** Map-dot colour from PM2.5 (US AQI breakpoint bands, µg/m³). */
export function pm25Color(pm25) {
  if (pm25 === null || pm25 === undefined) return '#6b7785';
  if (pm25 <= 12) return '#51cf66';
  if (pm25 <= 35.4) return '#ffd43b';
  if (pm25 <= 55.4) return '#ff922b';
  if (pm25 <= 150.4) return '#ff6b6b';
  return '#b04dff';
}

function rowTimeIso(timestamp) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(
    String(timestamp || ''),
  );
  return m ? `${m[1]}T${m[2]}Z` : null;
}

/**
 * Group one area pull into stations. Rows repeat (several recent
 * samples per sensor): the newest row per sensor wins, then sensors
 * sharing a location merge into one station. Pure: `now` injectable.
 * Returns every station in the pull, nearest first, each with
 * distanceKm from the county centre and an inArea flag — the caller
 * decides which may become map features.
 */
export function parseSensorCommunity(rows, now = Date.now()) {
  const newestBySensor = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const sensorId = row?.sensor?.id;
    const loc = row?.location || {};
    const lat = num(loc.latitude);
    const lon = num(loc.longitude);
    if (sensorId == null || lat === null || lon === null) continue;
    const prev = newestBySensor.get(sensorId);
    if (prev && String(prev.timestamp) >= String(row.timestamp)) continue;
    newestBySensor.set(sensorId, row);
  }
  const byLocation = new Map();
  for (const row of newestBySensor.values()) {
    const loc = row.location;
    const key = String(loc.id ?? `${loc.latitude},${loc.longitude}`);
    let st = byLocation.get(key);
    if (!st) {
      const lat = num(loc.latitude);
      const lon = num(loc.longitude);
      st = {
        locationId: key,
        lat,
        lon,
        distanceKm:
          Math.round(haversineKm(SC_CENTER.lat, SC_CENTER.lon, lat, lon) * 10) /
          10,
        inArea: inBox(lat, lon),
        sensorTypes: [],
        reading: {
          pm25: null,
          pm10: null,
          tempC: null,
          humidityPct: null,
          pressureHPa: null,
        },
        observedAt: null,
      };
      byLocation.set(key, st);
    }
    const typeName = row?.sensor?.sensor_type?.name || null;
    if (typeName && !st.sensorTypes.includes(typeName))
      st.sensorTypes.push(typeName);
    for (const v of row?.sensordatavalues || []) {
      const value = num(v?.value);
      if (value === null) continue;
      if (v.value_type === 'P2') st.reading.pm25 = value;
      else if (v.value_type === 'P1') st.reading.pm10 = value;
      else if (v.value_type === 'temperature') st.reading.tempC = value;
      else if (v.value_type === 'humidity') st.reading.humidityPct = value;
      else if (v.value_type === 'pressure')
        st.reading.pressureHPa = Math.round((value / 100) * 10) / 10;
    }
    const iso = rowTimeIso(row.timestamp);
    if (iso && (!st.observedAt || iso > st.observedAt)) st.observedAt = iso;
  }
  const stations = [...byLocation.values()].map((st) => ({
    ...st,
    status:
      st.observedAt && now - Date.parse(st.observedAt) <= OBS_STALE_MS
        ? 'observed'
        : 'not-reporting',
  }));
  stations.sort((a, b) => a.distanceKm - b.distanceKm);
  return stations;
}

export function stationFeature(st) {
  const pm = st.reading.pm25;
  return {
    id: `sensorcommunity:${st.locationId}`,
    kind: 'air-quality-sensor',
    geometry: { type: 'Point', lat: st.lat, lon: st.lon },
    title: `Sensor.Community station ${st.locationId}`,
    network: 'Sensor.Community',
    status: st.status,
    observedAt: st.observedAt,
    reading: st.reading,
    sensorTypes: st.sensorTypes,
    color: pm25Color(pm),
    label:
      pm !== null
        ? `PM2.5 ${pm} µg/m³`
        : `Sensor.Community station ${st.locationId}`,
    link: 'https://maps.sensor.community/',
  };
}

async function load() {
  const rows = await fetchJson(AREA_URL, { timeoutMs: 30000 });
  const stations = parseSensorCommunity(rows);
  const inArea = stations.filter((s) => s.inArea);
  const nearest = stations[0] || null;
  return {
    features: inArea.map(stationFeature),
    note: inArea.length
      ? null
      : nearest
        ? `No Sensor.Community sensors are reporting in the Cape May County area. The nearest reporting station is ${nearest.distanceKm} km away; the layer populates automatically if a local sensor comes online.`
        : 'No Sensor.Community sensors are reporting within 300 km of Cape May County right now.',
    summary: {
      stationsInArea: inArea.length,
      stationsInPull: stations.length,
      pullRadiusKm: SC_PULL_RADIUS_KM,
      nearest: nearest
        ? {
            locationId: nearest.locationId,
            lat: nearest.lat,
            lon: nearest.lon,
            distanceKm: nearest.distanceKm,
            status: nearest.status,
            observedAt: nearest.observedAt,
            pm25: nearest.reading.pm25,
            pm10: nearest.reading.pm10,
            tempC: nearest.reading.tempC,
            humidityPct: nearest.reading.humidityPct,
          }
        : null,
    },
  };
}

export const sensorCommunity = createSource({
  name: 'air-quality-sensors',
  source: {
    name: 'Sensor.Community (citizen air-quality network)',
    url: 'https://sensor.community/',
    license: 'Open data — credit Sensor.Community',
  },
  ttlMs: 10 * 60e3,
  staleAfterMs: 30 * 60e3,
  load,
});
