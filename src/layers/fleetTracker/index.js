import * as Cesium from 'cesium';
import {
  FLEET_TRACKER_OVERLAY_SOURCE_ID,
  FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
  FLEET_TRACKER_ATTRIBUTION,
  statusColor,
  statusLabel,
  createFleetTrackerOverlayEntry,
  selectFleetTrackerOverlayCohort,
  mapAnalystRecord,
} from './model.js';
import { buildCircleDescriptors } from './records.js';
export * from './model.js';
export * from './records.js';
export { createFleetTrackerSource } from './source.js';

// A portable package (no i18n): the error stays English data and the layer
// panel shows it translated.
const msg = (text) => text;

/**
 * Fleet Tracker (USNI) — the weekly USNI News Fleet and Marine Tracker,
 * plotted as BROAD REGION CIRCLES for the capital ships (carriers CVN,
 * big-deck amphibs LHA/LHD) named in the newest article.
 *
 * CIRCLES ONLY, BY DESIGN: the Navy does not publish exact ship
 * positions and USNI reports regions. Each circle is a region centroid
 * + the region table's broad radius — never a pin, never a point
 * marker, never a position claim. The panel carries the caveat
 * ("Approximate region, not an exact position") and the article date,
 * and links the source article.
 *
 * Data is bundled (snapshots.json): USNI sits behind Cloudflare bot
 * protection, the project does not evade bot protection, so the weekly
 * reader extracts the facts at a human pace and they ship with the app.
 * Weekly refresh = append the newest snapshot to snapshots.json; see
 * README.md in this folder and DATA_SOURCES.md.
 *
 * Credit: "Source: USNI News Fleet and Marine Tracker" — facts only,
 * always linked to the article; no article text is republished.
 */
export function createFleetTrackerLayer({ source, overlayHost } = {}) {
  if (typeof source?.getSnapshot !== 'function')
    throw new TypeError('Fleet tracker requires a snapshot source');
  if (!overlayHost)
    throw new TypeError('Fleet tracker requires an overlay host');
  let _viewer = null;
  let _request = null;
  let _dataSource = null;
  let _snapshot = null;
  let _count = 0;
  let _lastUpdate = null;
  let _lastError = null;
  let _enabled = false;
  let _rowControlsListener = null;

  const layer = {
    id: 'fleet-tracker',
    name: 'Fleet Tracker (USNI)',
    icon: '🚢',
    source: 'USNI News Fleet and Marine Tracker',
    updateInterval: 3600000,

    init(viewer) {
      if (_viewer)
        throw new Error('Fleet tracker layer is already initialized');
      _viewer = viewer;
      _dataSource = new Cesium.CustomDataSource('fleet-tracker');
      _dataSource.show = false;
      viewer.dataSources.add(_dataSource);
      _snapshot = null;
      _count = 0;
      _lastUpdate = null;
      _lastError = null;
      _enabled = false;
      overlayHost.setVisible(FLEET_TRACKER_OVERLAY_SOURCE_ID, false);
      console.log('[Data:FleetTracker] Initialized');
    },

    enable(viewer) {
      _enabled = true;
      if (_dataSource) _dataSource.show = true;
      overlayHost.setVisible(FLEET_TRACKER_OVERLAY_SOURCE_ID, true);
    },

    disable(viewer) {
      _request?.abort();
      _request = null;
      _enabled = false;
      if (_dataSource) _dataSource.show = false;
      overlayHost.clearSource(FLEET_TRACKER_OVERLAY_SOURCE_ID);
      overlayHost.setVisible(FLEET_TRACKER_OVERLAY_SOURCE_ID, false);
    },

    async update(viewer) {
      if (!_enabled || !_dataSource) return false;
      _request?.abort();
      const request = new AbortController();
      _request = request;
      try {
        const snapshot = await source.getSnapshot({ signal: request.signal });
        if (request.signal.aborted || _request !== request || !_enabled)
          return false;

        const week = snapshot?.latest ?? null;
        const descriptors = buildCircleDescriptors(week);
        const nextEntities = [];
        const overlayEntries = [];

        for (const circle of descriptors) {
          const color = statusColor(circle.status);
          const position = Cesium.Cartesian3.fromDegrees(
            circle.lon,
            circle.lat,
          );
          // Ellipse ONLY: no point, billboard or label graphic ever
          // attaches to the entity — a marker would read as a position.
          nextEntities.push(
            new Cesium.Entity({
              id: `fleet-tracker:${circle.id}`,
              position,
              ellipse: {
                semiMajorAxis: circle.radiusM,
                semiMinorAxis: circle.radiusM,
                material: new Cesium.ColorMaterialProperty(
                  color.withAlpha(0.15),
                ),
                outline: true,
                outlineColor: color.withAlpha(0.9),
                outlineWidth: 2,
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
              },
              properties: {
                ship: circle.ship,
                hull: circle.hull,
                group: circle.group,
                region: circle.region,
                status: circle.status,
                radiusNm: circle.radiusNm,
                articleDate: circle.articleDate,
              },
            }),
          );
          overlayEntries.push(
            createFleetTrackerOverlayEntry({
              id: circle.id,
              position,
              record: circle,
            }),
          );
        }

        _dataSource.entities.removeAll();
        for (const entity of nextEntities) _dataSource.entities.add(entity);
        if (_enabled) {
          overlayHost.setEntries(
            FLEET_TRACKER_OVERLAY_SOURCE_ID,
            selectFleetTrackerOverlayCohort(overlayEntries),
            {
              cohortLimit: FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
              collisionCapacity: FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
              moving: false,
            },
          );
        }

        _snapshot = snapshot;
        _count = descriptors.length;
        _lastUpdate = Date.now();
        _lastError = null;
        _rowControlsListener?.();
        console.log(
          `[Data:FleetTracker] Updated: ${_count} region circles (tracker ${week?.articleDate ?? 'unknown'})`,
        );
        return true;
      } catch (e) {
        if (request.signal.aborted || _request !== request || !_enabled)
          return false;
        console.warn('[Data:FleetTracker] Snapshot error:', e);
        _lastError = e?.message || msg('Fleet tracker source unavailable');
        return false;
      } finally {
        if (_request === request) _request = null;
      }
    },

    destroy(viewer = _viewer) {
      _request?.abort();
      _request = null;
      _viewer = null;
      _enabled = false;
      _rowControlsListener = null;
      overlayHost.clearSource(FLEET_TRACKER_OVERLAY_SOURCE_ID);
      overlayHost.setVisible(FLEET_TRACKER_OVERLAY_SOURCE_ID, false);
      if (_dataSource) {
        viewer.dataSources.remove(_dataSource, true);
        _dataSource = null;
      }
      _snapshot = null;
      _count = 0;
      _lastUpdate = null;
      _lastError = null;
    },

    /**
     * Panel readout: the caveat and article date ride `info`/`infoTitle`,
     * the legend keys the status colours, and the list names every ship
     * in the current week (ship + hull, group, region, status).
     */
    getRowControls() {
      const week = _snapshot?.latest ?? null;
      if (!week) {
        return {
          info: msg(
            'Weekly carrier and amphibious group regions not loaded yet',
          ),
          infoTitle: FLEET_TRACKER_ATTRIBUTION,
          legend: [],
          list: null,
        };
      }
      const counts = new Map();
      for (const ship of week.ships)
        counts.set(ship.status, (counts.get(ship.status) ?? 0) + 1);
      const legend = [...counts.entries()].map(([status, count]) => ({
        label: msg(statusLabel(status)),
        color: statusColor(status).toCssColorString(),
        count,
      }));
      const items = week.ships.map((ship, index) => ({
        id: ship.id,
        ordinal: index + 1,
        lead: `${ship.ship} (${ship.hull})`,
        text: [ship.group, ship.region, statusLabel(ship.status)]
          .filter(Boolean)
          .join(' · '),
        disabled: true,
      }));
      return {
        info: week.caveat,
        infoTitle: msg(
          `USNI News Fleet and Marine Tracker, ${week.articleDate}` +
            (week.articleUrl ? ` — ${week.articleUrl}` : '') +
            '. Each circle is a broad operating region from the weekly tracker; the Navy does not publish exact ship positions.',
        ),
        legend,
        list: {
          ariaLabel: msg('Capital ships in the current tracker week'),
          items,
        },
      };
    },

    setRowControlsListener(listener) {
      _rowControlsListener = typeof listener === 'function' ? listener : null;
    },

    /**
     * Snapshot the layer's region circles as plain JSON-safe objects for
     * the analyst query engine. On-demand only — zero per-frame cost.
     * Returns [] while the layer is disabled or empty. lat/lon are region
     * centroids; radiusNm is the region breadth (see records.js).
     * @param {number} [maxCount=2000] - Maximum records to return.
     * @returns {Array<Object>} See mapAnalystRecord for the record shape.
     */
    getAnalystRecords(maxCount = 2000) {
      if (!_dataSource || !_dataSource.show) return [];
      const entities = _dataSource.entities.values;
      if (!entities.length) return [];
      const limit = Number.isFinite(maxCount)
        ? Math.max(1, Math.floor(maxCount))
        : 2000;
      const now = Cesium.JulianDate.now();
      const result = [];
      for (const entity of entities) {
        if (result.length >= limit) break;
        const cartesian = entity.position
          ? entity.position.getValue(now)
          : null;
        const carto = cartesian
          ? Cesium.Cartographic.fromCartesian(cartesian)
          : null;
        const p = entity.properties;
        result.push(
          mapAnalystRecord(
            {
              id: entity.id?.replace(/^fleet-tracker:/, '') ?? null,
              ship: p?.ship?.getValue(now) ?? null,
              hull: p?.hull?.getValue(now) ?? null,
              group: p?.group?.getValue(now) ?? null,
              region: p?.region?.getValue(now) ?? null,
              status: p?.status?.getValue(now) ?? null,
              radiusNm: p?.radiusNm?.getValue(now),
              articleDate: p?.articleDate?.getValue(now) ?? null,
              lat: carto ? Cesium.Math.toDegrees(carto.latitude) : null,
              lon: carto ? Cesium.Math.toDegrees(carto.longitude) : null,
            },
            result.length,
          ),
        );
      }
      return result;
    },

    getStats() {
      return {
        count: _count,
        weeks: _snapshot?.weeks?.length ?? 0,
        articleDate: _snapshot?.articleDate ?? null,
        articleUrl: _snapshot?.articleUrl ?? null,
        lastUpdate: _lastUpdate,
        error: _lastError,
      };
    },
  };
  return layer;
}
