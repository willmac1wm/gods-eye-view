/**
 * USNI News Fleet and Marine Tracker: normalize the bundled weekly
 * snapshots into per-ship region circles. Pure: no fetch, no DOM, no
 * Cesium.
 *
 * The data is collected by the weekly reader (a human-paced read of the
 * newest tracker article — USNI sits behind Cloudflare bot protection,
 * so there is NO automated fetch; see DATA_SOURCES.md and
 * ~/workspace/cape-news/USNI-FLEET-WATCH-BLOCKED.md). Each snapshot names
 * a broad region per capital ship (carriers CVN, big-deck amphibs
 * LHA/LHD); the reader mapped each named region to a centroid + broad
 * radius from the region table. A record here is a REGION, never a ship
 * position: the Navy does not publish exact positions, and this layer
 * draws circles only — a pin would claim a precision the source does
 * not have.
 *
 * Weekly refresh: append the newest snapshot object (exactly the JSON
 * the weekly reader writes) to `weeks` in snapshots.json — no code
 * change. See README.md in this folder.
 * @module layers/fleetTracker/records
 */
import snapshotsData from './snapshots.json' with { type: 'json' };

/** The caveat that must travel with every display of this data. */
export const FLEET_TRACKER_CAVEAT =
  'Approximate region, not an exact position — source: USNI News Fleet and Marine Tracker';

/** Exact conversion: 1 nautical mile = 1,852 metres (international definition). */
export const METERS_PER_NAUTICAL_MILE = 1852;

/** Convert a region radius in nautical miles to metres (Cesium ellipse axes). */
export function nauticalMilesToMeters(nm) {
  return Number.isFinite(nm) ? nm * METERS_PER_NAUTICAL_MILE : null;
}

/** Hull designator → URL/record slug, e.g. "CVN-73" → "cvn-73". */
export function hullSlug(hull) {
  return String(hull ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Incident key per the design note: `usni-fleet-<article-date>-<hull-slug>`. */
export function fleetRecordId(articleDate, hull) {
  return `usni-fleet-${articleDate}-${hullSlug(hull)}`;
}

const HULL_PATTERN = /^(CVN|LHA|LHD)-\d+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function textOrNull(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function isValidLatLon(lat, lon) {
  return (
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    Number.isFinite(lon) &&
    lon >= -180 &&
    lon <= 180
  );
}

/**
 * Validate one ship record from a snapshot. Returns the normalized record
 * or null — a record with no usable region geometry is SKIPPED, never
 * guessed (the reader already skipped regions outside the region table;
 * this is the second gate, for malformed data).
 */
export function normalizeShipRecord(raw, articleDate) {
  if (!raw || typeof raw !== 'object') return null;
  const ship = textOrNull(raw.ship);
  const hull = textOrNull(raw.hull)?.toUpperCase() ?? null;
  if (!ship || !hull || !HULL_PATTERN.test(hull)) return null;
  const lat = raw.center_lat;
  const lon = raw.center_lon;
  const radiusNm = raw.radius_nm;
  if (!isValidLatLon(lat, lon)) return null;
  if (!Number.isFinite(radiusNm) || radiusNm <= 0) return null;
  return {
    id: fleetRecordId(articleDate, hull),
    ship,
    hull,
    group: textOrNull(raw.group) ?? 'Independent',
    region: textOrNull(raw.region),
    status: textOrNull(raw.status) ?? 'operating',
    lat,
    lon,
    radiusNm,
    note: textOrNull(raw.note),
  };
}

/**
 * Validate one weekly snapshot. Returns null when the snapshot has no
 * usable article date; ships that fail validation are dropped, and a
 * week whose ships all fail is kept out (returns null).
 */
export function normalizeWeekSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const articleDate = textOrNull(raw.article_date);
  if (!articleDate || !DATE_PATTERN.test(articleDate)) return null;
  if (!Array.isArray(raw.ships)) return null;
  const ships = raw.ships
    .map((ship) => normalizeShipRecord(ship, articleDate))
    .filter(Boolean);
  if (!ships.length) return null;
  return {
    articleDate,
    articleUrl: textOrNull(raw.article_url),
    caveat: textOrNull(raw.caveat) ?? FLEET_TRACKER_CAVEAT,
    notes: textOrNull(raw.notes),
    ships,
  };
}

/** Normalize a `{ weeks: [...] }` bundle into weeks sorted oldest → newest. */
export function normalizeSnapshotBundle(bundle) {
  const rawWeeks = Array.isArray(bundle?.weeks) ? bundle.weeks : [];
  const byDate = new Map();
  for (const raw of rawWeeks) {
    const week = normalizeWeekSnapshot(raw);
    if (week) byDate.set(week.articleDate, week);
  }
  return [...byDate.values()].sort((a, b) =>
    a.articleDate < b.articleDate ? -1 : a.articleDate > b.articleDate ? 1 : 0,
  );
}

/** The bundled weekly snapshots, normalized and oldest → newest. */
export const FLEET_TRACKER_WEEKS = Object.freeze(
  normalizeSnapshotBundle(snapshotsData),
);

/** The newest week in a normalized bundle (the one the map draws). */
export function selectLatestWeek(weeks) {
  if (!Array.isArray(weeks) || !weeks.length) return null;
  return weeks.reduce((latest, week) =>
    week.articleDate > latest.articleDate ? week : latest,
  );
}

/**
 * One circle descriptor per ship in a week. Every descriptor is a circle:
 * a center + a positive radius in metres. There is deliberately no
 * point/pin descriptor shape in this layer — see the module header.
 */
export function buildCircleDescriptors(week) {
  if (!week || !Array.isArray(week.ships)) return [];
  return week.ships.map((ship) => ({
    id: ship.id,
    shape: 'circle',
    ship: ship.ship,
    hull: ship.hull,
    group: ship.group,
    region: ship.region,
    status: ship.status,
    note: ship.note,
    lat: ship.lat,
    lon: ship.lon,
    radiusNm: ship.radiusNm,
    radiusM: nauticalMilesToMeters(ship.radiusNm),
    articleDate: week.articleDate,
  }));
}
