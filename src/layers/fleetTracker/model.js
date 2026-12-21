import * as Cesium from 'cesium';

export const FLEET_TRACKER_OVERLAY_SOURCE_ID = 'fleet-tracker';
export const FLEET_TRACKER_OVERLAY_COHORT_LIMIT = 24;
export const FLEET_TRACKER_ATTRIBUTION =
  'Source: USNI News Fleet and Marine Tracker';

/**
 * Status colours. At-sea statuses get saturated hues; in port is grey —
 * a ship in port is not a presence on the operating picture. The circles
 * are broad regions (hundreds of nautical miles), so fills stay light:
 * the outline carries the colour, the fill only tints.
 */
export const FLEET_STATUS_COLORS = Object.freeze({
  operating: Cesium.Color.fromCssColorString('#4da6ff'),
  underway: Cesium.Color.fromCssColorString('#2fd4c4'),
  'in port': Cesium.Color.fromCssColorString('#9aa4b2'),
});

const DEFAULT_STATUS_COLOR = FLEET_STATUS_COLORS.operating;

export function statusColor(status) {
  return FLEET_STATUS_COLORS[status] ?? DEFAULT_STATUS_COLOR;
}

const STATUS_LABELS = Object.freeze({
  operating: 'Operating',
  underway: 'Underway',
  'in port': 'In port',
});

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? 'Operating';
}

const STATUS_RANK = Object.freeze({ operating: 2, underway: 1, 'in port': 0 });

/**
 * One overlay label per ship circle: "USS George Washington (CVN-73)".
 * The subtitle carries group, region and status. The label sits at the
 * region CENTROID — it labels the circle, it is not a ship marker; the
 * circle itself is the statement, and the panel shows the caveat.
 */
export function createFleetTrackerOverlayEntry({ id, position, record }) {
  const title = `${record?.ship ?? 'Unknown ship'}${record?.hull ? ` (${record.hull})` : ''}`;
  const subtitle =
    [record?.group, record?.region, statusLabel(record?.status)]
      .filter(Boolean)
      .join(' · ') || null;
  return {
    id: String(id),
    position,
    variant: 'label',
    title,
    subtitle,
    accent: statusColor(record?.status).toCssColorString(),
    priority:
      (STATUS_RANK[record?.status] ?? 0) * 1_000_000 + (record?.ship ? 1 : 0),
    collisionGroup: 'ambient-label',
    paintLane: 'ambient-label',
    interactive: false,
    edgeFade: 'keyhole',
    horizonCull: true,
    terrainOcclusion: false,
    gapPx: 15,
    verticalOnly: true,
    placement: 'above',
  };
}

/** Pick ids of this layer's circle entities are `fleet-tracker:<ship id>`. */
export const FLEET_TRACKER_PICK_PREFIX = 'fleet-tracker:';

/** The ship id behind a picked entity id, or null when the pick is not ours. */
export function fleetShipIdFromPickId(pickId) {
  const id = String(pickId ?? '');
  return id.startsWith(FLEET_TRACKER_PICK_PREFIX) &&
    id.length > FLEET_TRACKER_PICK_PREFIX.length
    ? id.slice(FLEET_TRACKER_PICK_PREFIX.length)
    : null;
}

/** Mean Earth radius in metres: the region circles are broad, so a sphere is exact enough. */
const EARTH_RADIUS_M = 6371008.8;

/** Great-circle distance in metres between two lat/lon points (degrees). */
export function greatCircleDistanceM(latA, lonA, latB, lonB) {
  const rad = Math.PI / 180;
  const dLat = (latB - latA) * rad;
  const dLon = (lonB - lonA) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(latA * rad) * Math.cos(latB * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Every circle that covers a point, in the given (snapshot) order. This is
 * the stack at a click: ships that share a region centroid and radius cover
 * exactly the same points, so they always resolve together, and circles that
 * only partly overlap resolve together wherever they overlap.
 * @param {Array<{lat: number, lon: number, radiusM: number}>} circles
 * @param {number} lat Point latitude, degrees.
 * @param {number} lon Point longitude, degrees.
 */
export function circlesCoveringPoint(circles, lat, lon) {
  if (!Array.isArray(circles) || !Number.isFinite(lat) || !Number.isFinite(lon))
    return [];
  return circles.filter(
    (circle) =>
      Number.isFinite(circle.radiusM) &&
      greatCircleDistanceM(circle.lat, circle.lon, lat, lon) <= circle.radiusM,
  );
}

/**
 * The id to select on the next click of a stack: the first ship when the
 * current selection is not in the stack, otherwise the one after it, wrapping.
 */
export function nextInStack(ids, currentId) {
  if (!Array.isArray(ids) || ids.length === 0) return null;
  const index = ids.indexOf(currentId);
  return ids[(index + 1) % ids.length];
}

/** "USS George H. W. Bush (CVN-77)". */
export function fleetShipTitle(record) {
  return `${record?.ship ?? 'Unknown ship'}${record?.hull ? ` (${record.hull})` : ''}`;
}

/** "Carrier Strike Group 10 · Arabian Sea · Operating". */
export function fleetShipSummary(record) {
  return (
    [record?.group, record?.region, statusLabel(record?.status)]
      .filter(Boolean)
      .join(' · ') || null
  );
}

// Plain English with `{name}` interpolation when no translator is injected.
// This package carries no i18n: the application passes its `t`.
const interpolate = (text, vars) =>
  vars
    ? text.replace(/\{(\w+)\}/g, (match, key) =>
        vars[key] === undefined ? match : String(vars[key]),
      )
    : text;

/** "Ship 2 of 3 here. Click again for the next." for a stacked selection. */
export function fleetStackLine(index, count, t = interpolate) {
  return t('Ship {index} of {count} here. Click again for the next.', {
    index: index + 1,
    count,
  });
}

/**
 * The card for the selected ship. When several ships share the spot it also
 * says where in the stack the selection is and lists every ship, so a stack
 * is never resolved silently. The card sits at the region CENTROID like the
 * label: it describes the circle, it is not a ship marker.
 * @param {object} args
 * @param {object} args.record The selected ship's circle descriptor.
 * @param {Array<object>} [args.stack] Every ship at the click, in cycle order.
 * @param {Function} [args.t] Translator; plain English by default.
 */
export function createFleetTrackerCardEntry({
  position,
  record,
  caveat,
  stack = [],
  t = interpolate,
}) {
  const stacked = stack.length > 1;
  const index = stack.findIndex((item) => item.id === record.id);
  const details = [fleetShipSummary(record)].filter(Boolean);
  // The long source credit rides the panel; the card keeps the claim short.
  const claim = String(caveat ?? '').split(' — ')[0];
  if (claim) details.push(claim);
  if (stacked && index >= 0) {
    details.push(fleetStackLine(index, stack.length, t));
    for (const item of stack)
      details.push(
        `${item.id === record.id ? '▶' : '○'} ${fleetShipTitle(item)}`,
      );
  }
  return {
    id: `card:${record.id}`,
    position,
    variant: 'selected',
    title: fleetShipTitle(record),
    details,
    accent: statusColor(record.status).toCssColorString(),
    selected: true,
    protected: true,
    // Clickable so stepping through a stack works even when the card extends
    // past a smaller port circle at wide zoom.
    interactive: true,
    priority: Number.MAX_SAFE_INTEGER,
    gapPx: 15,
    verticalOnly: true,
    placement: 'above',
  };
}

/** Keep at-sea ships first, then stable name order, capped at the cohort limit. */
export function selectFleetTrackerOverlayCohort(
  entries,
  limit = FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
) {
  const cap = Math.max(
    0,
    Math.min(
      FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
      Math.floor(Number(limit) || 0),
    ),
  );
  if (!Array.isArray(entries) || cap === 0) return [];
  return entries
    .slice()
    .sort(
      (a, b) =>
        b.priority - a.priority || String(a.id).localeCompare(String(b.id)),
    )
    .slice(0, cap);
}

/**
 * Analyst seam (mirror of mapAnalystRecord in sibling layers). Pure — no
 * Cesium types. A record is a region circle: lat/lon are the region
 * centroid and radiusNm its breadth, never a ship position.
 */
export function mapAnalystRecord(raw, index = 0) {
  const num = (v) => (Number.isFinite(v) ? v : null);
  const text = (v) => {
    const t = String(v ?? '').trim();
    return t || null;
  };
  return {
    id: text(raw?.id) || `usni-fleet-${String(index).padStart(4, '0')}`,
    ship: text(raw?.ship),
    hull: text(raw?.hull),
    group: text(raw?.group),
    region: text(raw?.region),
    status: text(raw?.status),
    lat: num(raw?.lat),
    lon: num(raw?.lon),
    radiusNm: num(raw?.radiusNm),
    articleDate: text(raw?.articleDate),
  };
}

export {
  FLEET_TRACKER_CAVEAT,
  FLEET_TRACKER_WEEKS,
  buildCircleDescriptors,
  nauticalMilesToMeters,
  selectLatestWeek,
} from './records.js';
