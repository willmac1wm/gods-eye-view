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
