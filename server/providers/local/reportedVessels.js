/**
 * Reported vessels — estimated positions for ships that do not
 * broadcast AIS (Navy warships above all), computed from individual
 * ship REPORTS received by Cape May Dispatch: a sighting, an official
 * release, a radio call, any source that placed a vessel at or near a
 * position at a time.
 *
 * The reports live in the sidecar store (sidecar/app/vessel_reports.py,
 * docs/VESSEL-REPORTS.md): POST /api/vessel-reports or a JSON file
 * dropped in the ingest folder. This provider fetches the current set
 * and computes, per report, the estimate the map draws:
 *
 *   centre  the reported position, dead-reckoned along the reported
 *           course + speed when the report carried them;
 *   radius  the probability circle: it starts at the report's own
 *           uncertainty and grows with the report's age, because a
 *           moving ship could be anywhere the elapsed time allows.
 *
 * A reported vessel is NEVER a live position and never renders as one:
 * the layer draws a dashed probability circle with a REPORTED panel
 * record ("Estimated from a report — not a live position or AIS fix"),
 * in a colour no AIS contact uses.
 *
 * Model constants (all env-overridable, defaults in parentheses):
 *   GEV_REPORTED_VESSELS_DEFAULT_UNCERTAINTY_NM (5)   radius at report
 *           time for a position report with no stated uncertainty
 *   GEV_REPORTED_VESSELS_AREA_UNCERTAINTY_NM    (15)  FALLBACK radius
 *           at report time for a named-area report whose record
 *           carries no characteristic radius of its own — the sidecar
 *           store normally stamps one from its named-area library
 *           (sidecar/app/vessel_reports.py NAMED_AREAS), and that
 *           stamped radius is what the model uses
 *   GEV_REPORTED_VESSELS_DEFAULT_SPEED_KT       (15)  planning speed
 *           for radius growth when the report carried no speed
 *   GEV_REPORTED_VESSELS_MAX_RADIUS_NM          (100) circle cap for
 *           POSITION reports only. An area report starts at its named
 *           area's own scale — a sea is bigger than the cap — and the
 *           cap never shrinks it; area growth is bounded by the 48 h
 *           lifetime instead (worst case at the defaults: the largest
 *           area radius, 900 nm, + 15 kt x 48 h = 1,620 nm)
 *   GEV_REPORTED_VESSELS_TTL_HOURS              (48)  report lifetime;
 *           matches the sidecar store's VESSEL_REPORTS_TTL_HOURS
 */
import { createSource, fetchJson, num } from './core.js';
import { resolveSidecarUrl } from '../sidecar.js';

const NM_KM = 1.852;
const EARTH_RADIUS_KM = 6371;

function envNum(env, name, fallback) {
  const value = num(env?.[name]);
  return value != null && value > 0 ? value : fallback;
}

export function reportedVesselConfig(env = process.env) {
  return {
    defaultUncertaintyNm: envNum(
      env,
      'GEV_REPORTED_VESSELS_DEFAULT_UNCERTAINTY_NM',
      5,
    ),
    areaUncertaintyNm: envNum(
      env,
      'GEV_REPORTED_VESSELS_AREA_UNCERTAINTY_NM',
      15,
    ),
    defaultSpeedKt: envNum(env, 'GEV_REPORTED_VESSELS_DEFAULT_SPEED_KT', 15),
    maxRadiusNm: envNum(env, 'GEV_REPORTED_VESSELS_MAX_RADIUS_NM', 100),
    ttlHours: envNum(env, 'GEV_REPORTED_VESSELS_TTL_HOURS', 48),
  };
}

/** Move a point along a course (degrees true) at a speed for a time. */
export function deadReckon(lat, lon, courseDeg, speedKt, hours) {
  if (!(hours > 0) || !(speedKt > 0) || courseDeg == null) return { lat, lon };
  const distanceKm = speedKt * hours * NM_KM;
  const angular = distanceKm / EARTH_RADIUS_KM;
  const bearing = (courseDeg * Math.PI) / 180;
  const lat1 = (lat * Math.PI) / 180;
  const lon1 = (lon * Math.PI) / 180;
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(angular) +
      Math.cos(lat1) * Math.sin(angular) * Math.cos(bearing),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angular) * Math.cos(lat1),
      Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2),
    );
  return { lat: (lat2 * 180) / Math.PI, lon: (lon2 * 180) / Math.PI };
}

/**
 * The estimate for one stored report at `nowMs`, or null when the
 * report has expired (older than the TTL) or is unusable. Pure: the
 * same report at the same instant always yields the same estimate.
 */
export function estimateReport(report, nowMs, config = reportedVesselConfig()) {
  const lat = num(report?.lat);
  const lon = num(report?.lon);
  const reportedMs = num(report?.reported_at_ms);
  if (lat == null || lon == null || reportedMs == null) return null;
  const ageHours = (nowMs - reportedMs) / 3600_000;
  if (ageHours < -1 || ageHours > config.ttlHours) return null;
  const age = Math.max(0, ageHours);
  const courseDeg = num(report.course_deg);
  const speedKt = num(report.speed_kt);
  const centre =
    courseDeg != null && speedKt != null
      ? deadReckon(lat, lon, courseDeg, speedKt, age)
      : { lat, lon };
  const stated = num(report.uncertainty_nm);
  const growthKt = speedKt ?? config.defaultSpeedKt;
  let startRadius;
  let radiusNm;
  if (report.position_kind === 'area') {
    // An area report starts at the named area's own scale (the
    // characteristic radius the sidecar stamped on the record; the
    // config value is only a fallback for records that carry none).
    // A stated uncertainty can widen that circle, never shrink it
    // below the extent of the area the report itself named. The
    // MAX_RADIUS cap does NOT apply: it governs position-report
    // growth, and a sea is bigger than the cap — the 48 h lifetime
    // is the bound on an area circle instead.
    const areaRadius = num(report.area_radius_nm) ?? config.areaUncertaintyNm;
    startRadius = Math.max(areaRadius, stated ?? 0);
    radiusNm = startRadius + growthKt * age;
  } else {
    startRadius = stated ?? config.defaultUncertaintyNm;
    radiusNm = Math.min(config.maxRadiusNm, startRadius + growthKt * age);
  }
  return {
    lat: centre.lat,
    lon: centre.lon,
    radiusNm: Math.round(radiusNm * 10) / 10,
    startRadiusNm: Math.round(startRadius * 10) / 10,
    ageHours: Math.round(age * 100) / 100,
    reportedAtMs: reportedMs,
  };
}

const round4 = (v) => Math.round(v * 10000) / 10000;

function positionText(report) {
  if (report.position_kind === 'area' && report.area) {
    return `${report.area} (named area — centre used)`;
  }
  const ns = report.lat >= 0 ? 'N' : 'S';
  const ew = report.lon >= 0 ? 'E' : 'W';
  return `${Math.abs(report.lat).toFixed(3)}° ${ns}, ${Math.abs(report.lon).toFixed(3)}° ${ew} (as reported)`;
}

function ageText(ageHours) {
  if (ageHours < 1) return `${Math.max(1, Math.round(ageHours * 60))} min ago`;
  if (ageHours < 24) return `${Math.round(ageHours * 10) / 10} h ago`;
  return `${Math.round(ageHours / 24)} d ago`;
}

/**
 * Stored sidecar reports -> map features. Expired reports drop out;
 * the newest report per vessel wins if the store ever sends two.
 */
export function normalizeReportedVessels(
  payload,
  nowMs = Date.now(),
  config = reportedVesselConfig(),
) {
  const reports = Array.isArray(payload?.reports) ? payload.reports : [];
  const byVessel = new Map();
  for (const report of reports) {
    const key =
      report?.vessel_key || String(report?.vessel || '').toLowerCase();
    if (!key) continue;
    const kept = byVessel.get(key);
    if (!kept || (report.reported_at_ms || 0) > (kept.reported_at_ms || 0)) {
      byVessel.set(key, report);
    }
  }
  const features = [];
  for (const report of byVessel.values()) {
    const estimate = estimateReport(report, nowMs, config);
    if (!estimate) continue;
    const courseDeg = num(report.course_deg);
    const speedKt = num(report.speed_kt);
    features.push({
      id: `reported-vessel:${report.vessel_key || report.vessel}`,
      kind: 'reported-vessel',
      geometry: {
        type: 'Point',
        lat: round4(estimate.lat),
        lon: round4(estimate.lon),
      },
      // The renderer's circle: radius around the estimated centre.
      circleRadiusNm: estimate.radiusNm,
      title: report.vessel,
      label: report.vessel,
      status: 'reported',
      color: '#ffb020',
      observedAt: report.reported_at,
      reportedAt: report.reported_at,
      sourceLabel: report.source,
      sourceRef: report.source_ref || null,
      link:
        typeof report.source_ref === 'string' &&
        /^https?:\/\//i.test(report.source_ref)
          ? report.source_ref
          : null,
      sourceText: report.text || null,
      positionText: positionText(report),
      area: report.area || null,
      courseDeg,
      speedKt,
      ageHours: estimate.ageHours,
      ageText: ageText(estimate.ageHours),
      radiusNm: estimate.radiusNm,
      areaRadiusNm: num(report.area_radius_nm),
      uncertaintyNm: num(report.uncertainty_nm),
    });
  }
  return features.sort((a, b) => a.ageHours - b.ageHours);
}

async function fetchReports(fetchImpl = fetchJson, env = process.env) {
  return fetchImpl(`${resolveSidecarUrl(env)}/api/vessel-reports`, {
    timeoutMs: 5000,
  });
}

export function createReportedVesselsSource({
  fetchImpl = fetchJson,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  const config = reportedVesselConfig(env);
  return createSource({
    name: 'reported-vessels',
    source: {
      name: 'Ship reports received by Cape May Dispatch',
      license:
        'Individual reports from the named sources, stored by Cape May Dispatch. Positions are estimates computed from those reports — not AIS and not an official track.',
    },
    ttlMs: 60e3,
    staleAfterMs: 5 * 60e3,
    async load() {
      const payload = await fetchReports(fetchImpl, env);
      const features = normalizeReportedVessels(payload, now(), config);
      return {
        status: 'live',
        note: features.length
          ? null
          : 'No vessel reports are currently active. Reports appear here when Cape May Dispatch receives one (a sighting, an official release, a radio call) and age off the map after 48 hours.',
        features,
      };
    },
  });
}

export const reportedVessels = createReportedVesselsSource();
