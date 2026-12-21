import * as Cesium from 'cesium';
import {
  FLEET_TRACKER_OVERLAY_SOURCE_ID,
  FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
  FLEET_TRACKER_ATTRIBUTION,
  statusColor,
  statusLabel,
  createFleetTrackerOverlayEntry,
  createFleetTrackerCardEntry,
  selectFleetTrackerOverlayCohort,
  mapAnalystRecord,
  circlesCoveringPoint,
  fleetShipIdFromPickId,
  fleetShipSummary,
  fleetShipTitle,
  fleetStackLine,
  nextInStack,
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
export function createFleetTrackerLayer({
  source,
  overlayHost,
  picking = null,
  screenSpaceEventHandlerFactory = null,
  pointer = null,
  translate = null,
  matchMedia = globalThis.matchMedia?.bind(globalThis),
} = {}) {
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
  let _runNavigation = null;
  let _navigationGeneration = 0;
  let _clickHandler = null;
  let _removeClickCapture = null;
  // Selection: the ship, and every ship at the spot it was picked from (the
  // stack the next click cycles through), in snapshot order.
  let _selectedId = null;
  let _stackIds = [];
  let _ambientEntries = [];
  /** @type {Map<string, {descriptor: object, position: object}>} */
  const _circles = new Map();
  const t = typeof translate === 'function' ? translate : undefined;

  const ordered = () => [..._circles.values()].map((entry) => entry.descriptor);
  const notifyRowControls = () => _rowControlsListener?.();
  const currentWeek = () => _snapshot?.latest ?? null;

  /** Ambient labels, plus the selected ship's card in place of its own label. */
  function publishOverlay() {
    if (!_enabled) return;
    const selected = _selectedId ? _circles.get(_selectedId) : null;
    const ambient = _ambientEntries.filter((entry) => entry.id !== _selectedId);
    const entries = selectFleetTrackerOverlayCohort(ambient);
    if (selected) {
      entries.push(
        createFleetTrackerCardEntry({
          position: selected.position,
          record: selected.descriptor,
          caveat: currentWeek()?.caveat,
          stack: _stackIds
            .map((id) => _circles.get(id)?.descriptor)
            .filter(Boolean),
          t,
        }),
      );
    }
    overlayHost.setEntries(FLEET_TRACKER_OVERLAY_SOURCE_ID, entries, {
      cohortLimit: FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
      collisionCapacity: FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
      moving: false,
    });
  }

  /** The selected circle fills a little deeper; the sizes never change. */
  function paintSelection() {
    for (const entity of _dataSource?.entities.values ?? []) {
      const id = fleetShipIdFromPickId(entity.id);
      const circle = _circles.get(id);
      if (!circle || !entity.ellipse) continue;
      entity.ellipse.material = new Cesium.ColorMaterialProperty(
        statusColor(circle.descriptor.status).withAlpha(
          id === _selectedId ? 0.32 : 0.15,
        ),
      );
    }
  }

  /** Ships at a spot: every circle covering it. Exact stacks always resolve whole. */
  function stackAt(lat, lon, pickedId = null) {
    const circles = ordered();
    let stack = circlesCoveringPoint(circles, lat, lon);
    const picked = pickedId ? _circles.get(pickedId)?.descriptor : null;
    if (picked && !stack.some((circle) => circle.id === picked.id)) {
      // The click point sits at the rim, where the sphere and the ellipsoid
      // disagree by a hair: fall back to the picked circle's exact stack.
      stack = circles.filter(
        (circle) =>
          circle.lat === picked.lat &&
          circle.lon === picked.lon &&
          circle.radiusM === picked.radiusM,
      );
    }
    return stack.map((circle) => circle.id);
  }

  function select(id, stackIds) {
    _selectedId = id;
    _stackIds = id ? stackIds : [];
    ++_navigationGeneration;
    paintSelection();
    publishOverlay();
    notifyRowControls();
  }

  function focusCircle(id) {
    const circle = _circles.get(id);
    if (!circle || !_runNavigation || !_viewer?.camera) return;
    const generation = ++_navigationGeneration;
    _runNavigation(() => {
      if (
        !_enabled ||
        generation !== _navigationGeneration ||
        _selectedId !== id
      )
        return;
      return _viewer.camera.flyToBoundingSphere(
        new Cesium.BoundingSphere(circle.position, circle.descriptor.radiusM),
        {
          duration: matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
            ? 0
            : 1.4,
        },
      );
    });
  }

  /** A click on a circle: select it, or step through the stack under the click. */
  function selectFromClick(pickedId, position) {
    const centre = _circles.get(pickedId).descriptor;
    let lat = centre.lat;
    let lon = centre.lon;
    const cartesian = _viewer.camera?.pickEllipsoid?.(
      position,
      _viewer.scene?.globe?.ellipsoid,
    );
    if (cartesian) {
      const carto = Cesium.Cartographic.fromCartesian(cartesian);
      lat = Cesium.Math.toDegrees(carto.latitude);
      lon = Cesium.Math.toDegrees(carto.longitude);
    }
    const stackIds = stackAt(lat, lon, pickedId);
    // The first click on a stack takes its first ship; each further click
    // steps to the next, and the card says which of how many it is showing.
    const id = stackIds.includes(_selectedId)
      ? nextInStack(stackIds, _selectedId)
      : stackIds[0];
    select(id, stackIds);
  }

  function installClickHandler() {
    if (_clickHandler || !_viewer || !screenSpaceEventHandlerFactory) return;
    const handler = screenSpaceEventHandlerFactory(_viewer);
    _clickHandler = handler;
    // Cards of sibling layers (AIS vessels) paint on a pointer-events:none
    // canvas above the globe, so the scene pick under one is our circle.
    // Their hit rectangles are read at pointer-up, before a sibling click
    // handler rebuilds them, and a click on such a card is theirs.
    const canvas = _viewer.scene?.canvas;
    let captured = null;
    const overlayHit = (x, y) => {
      const hit = overlayHost.hitTest?.(x, y);
      return hit ? { sourceId: hit.sourceId } : null;
    };
    const capture = (event) => {
      captured = null;
      const point = event.changedTouches?.[0] || event;
      if (!Number.isFinite(point.clientX) || !Number.isFinite(point.clientY))
        return;
      const rect = canvas.getBoundingClientRect();
      const x = point.clientX - rect.left;
      const y = point.clientY - rect.top;
      captured = { x, y, hit: overlayHit(x, y) };
    };
    const reset = () => {
      captured = null;
    };
    const captureEvents = ['pointerup', 'mouseup', 'touchend'];
    const resetEvents = [
      'pointerdown',
      'mousedown',
      'touchstart',
      'pointercancel',
      'touchcancel',
    ];
    if (typeof canvas?.addEventListener === 'function') {
      for (const type of captureEvents)
        canvas.addEventListener(type, capture, { capture: true });
      for (const type of resetEvents)
        canvas.addEventListener(type, reset, { capture: true });
    }
    _removeClickCapture = () => {
      for (const type of captureEvents)
        canvas?.removeEventListener?.(type, capture, { capture: true });
      for (const type of resetEvents)
        canvas?.removeEventListener?.(type, reset, { capture: true });
      captured = null;
    };
    handler.setInputAction((click) => {
      const snapshot = captured;
      captured = null;
      if (!_enabled || _clickHandler !== handler || !click?.position) return;
      if (pointer && !pointer.isPointerFree()) return;
      const { x, y } = click.position;
      const hit =
        snapshot && Math.abs(snapshot.x - x) < 1 && Math.abs(snapshot.y - y) < 1
          ? snapshot.hit
          : overlayHit(x, y);
      if (hit) {
        if (hit.sourceId !== FLEET_TRACKER_OVERLAY_SOURCE_ID) return;
        // Clicking the selected ship's own card steps through a stack (even
        // when the card sits past a smaller port circle) and never clears it.
        if (_selectedId && _stackIds.length > 1) {
          select(nextInStack(_stackIds, _selectedId), _stackIds);
        }
        return;
      }
      const picked = _viewer.scene.pick(click.position);
      const pickId = picked ? (picking?.resolvePickId?.(picked) ?? null) : null;
      const shipId = fleetShipIdFromPickId(pickId);
      if (shipId && _circles.has(shipId)) {
        selectFromClick(shipId, click.position);
        return;
      }
      // A pick that belongs to a sibling layer is not empty space.
      if (pickId && picking?.isOwnedByOtherLayer?.(layer.id, pickId)) return;
      if (_selectedId) select(null, []);
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  }

  function removeClickHandler() {
    const handler = _clickHandler;
    _clickHandler = null;
    _removeClickCapture?.();
    _removeClickCapture = null;
    if (handler && !handler.isDestroyed?.()) handler.destroy();
  }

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
      _circles.clear();
      _ambientEntries = [];
      _selectedId = null;
      _stackIds = [];
      overlayHost.setVisible(FLEET_TRACKER_OVERLAY_SOURCE_ID, false);
      console.log('[Data:FleetTracker] Initialized');
    },

    enable(viewer) {
      _enabled = true;
      if (_dataSource) _dataSource.show = true;
      overlayHost.setVisible(FLEET_TRACKER_OVERLAY_SOURCE_ID, true);
      picking?.registerPickOwner?.(
        layer.id,
        (pickId) =>
          _enabled && _circles.has(fleetShipIdFromPickId(pickId) ?? ''),
      );
      installClickHandler();
    },

    disable(viewer) {
      _request?.abort();
      _request = null;
      _enabled = false;
      picking?.unregisterPickOwner?.(layer.id);
      removeClickHandler();
      ++_navigationGeneration;
      _selectedId = null;
      _stackIds = [];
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
        const nextCircles = new Map();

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
          nextCircles.set(circle.id, { descriptor: circle, position });
        }

        _dataSource.entities.removeAll();
        for (const entity of nextEntities) _dataSource.entities.add(entity);
        _circles.clear();
        for (const [id, circle] of nextCircles) _circles.set(id, circle);
        _ambientEntries = overlayEntries;
        // A ship that left the tracker takes its selection with it.
        if (_selectedId && !_circles.has(_selectedId)) {
          _selectedId = null;
          _stackIds = [];
        } else if (_selectedId) {
          _stackIds = _stackIds.filter((id) => _circles.has(id));
        }
        _snapshot = snapshot;
        paintSelection();
        publishOverlay();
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
      _runNavigation = null;
      ++_navigationGeneration;
      picking?.unregisterPickOwner?.(layer.id);
      removeClickHandler();
      _circles.clear();
      _ambientEntries = [];
      _selectedId = null;
      _stackIds = [];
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
        active: ship.id === _selectedId,
        // Selecting a ship selects and frames its circle.
        params: { shipId: ship.id, focus: true },
      }));
      const selected = _selectedId ? _circles.get(_selectedId) : null;
      const stackIndex = _stackIds.indexOf(_selectedId);
      const info = selected
        ? [
            `${fleetShipTitle(selected.descriptor)} · ${fleetShipSummary(selected.descriptor)}`,
            _stackIds.length > 1 && stackIndex >= 0
              ? fleetStackLine(stackIndex, _stackIds.length, t)
              : null,
            week.caveat,
          ]
            .filter(Boolean)
            .join('\n')
        : week.caveat;
      return {
        info,
        infoTitle: msg(
          `USNI News Fleet and Marine Tracker, ${week.articleDate}` +
            (week.articleUrl ? ` — ${week.articleUrl}` : '') +
            '. Each circle is a broad operating region from the weekly tracker; the Navy does not publish exact ship positions. Choose a ship in the list or click a circle to select it; where circles overlap, click again to step through the ships.',
        ),
        legend,
        list: {
          ariaLabel: msg('Capital ships in the current tracker week'),
          items,
        },
      };
    },

    attachShellServices(services) {
      _runNavigation =
        typeof services?.runNavigation === 'function'
          ? services.runNavigation
          : null;
    },

    /**
     * Select a ship by id (`{ shipId }`), optionally framing its circle
     * (`focus: true`), or clear the selection (`{ clear: true }` or
     * `shipId: null`). Rejects an unknown ship rather than ignoring it.
     */
    setParams(params = {}) {
      if (!_enabled) return false;
      if (params.clear === true || params.shipId === null) {
        select(null, []);
        return true;
      }
      const circle =
        typeof params.shipId === 'string' ? _circles.get(params.shipId) : null;
      if (!circle) return false;
      const { lat, lon } = circle.descriptor;
      select(circle.descriptor.id, stackAt(lat, lon, circle.descriptor.id));
      if (params.focus === true) focusCircle(circle.descriptor.id);
      return true;
    },

    /** Voice/context lookup for a picked circle id. Names the region, not a position. */
    findByQuery(pickId) {
      const circle = _circles.get(fleetShipIdFromPickId(pickId) ?? '');
      if (!circle) return null;
      return {
        name: fleetShipTitle(circle.descriptor),
        latitude: circle.descriptor.lat,
        longitude: circle.descriptor.lon,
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

    getDiagnostics() {
      return {
        enabled: _enabled,
        selectedId: _selectedId,
        stackIds: [..._stackIds],
        selectionActive: _clickHandler !== null,
      };
    },
  };
  return layer;
}
