import assert from 'node:assert/strict';
import test from 'node:test';
import * as Cesium from 'cesium';
import { createFleetTrackerLayer } from './index.js';
import { createFleetTrackerSource } from './source.js';
import {
  circlesCoveringPoint,
  fleetShipIdFromPickId,
  nextInStack,
  buildCircleDescriptors,
  selectLatestWeek,
  FLEET_TRACKER_WEEKS,
} from './model.js';

const id = (hull) => `usni-fleet-2026-12-14-${hull.toLowerCase()}`;
const ARABIAN_SEA = ['CVN-77', 'CVN-71', 'LHD-8'].map(id);
// Norfolk's 150 nm port circles sit inside Kearsarge's 600 nm Western Atlantic
// region circle, so a click on Norfolk covers all three ships.
const NORFOLK_OVERLAP = ['CVN-68', 'LHD-1', 'LHD-3'].map(id);

function harness({ hitTest = () => null, pick } = {}) {
  const sources = [];
  const overlay = { entries: [], visible: null, cleared: 0 };
  const clicks = { handler: null, destroyed: 0 };
  const owners = new Map();
  const flights = [];
  const navigations = [];
  // What the camera sees under the next click: the pick and the ground point.
  const scene = { pick: pick ?? (() => null), ground: null };
  const viewer = {
    scene: { pick: (position) => scene.pick(position) },
    camera: {
      pickEllipsoid: () => scene.ground,
      flyToBoundingSphere: (sphere, options) => flights.push({ sphere, options }),
    },
    dataSources: {
      add: (value) => sources.push(value),
      remove: (value) => sources.splice(sources.indexOf(value), 1),
    },
  };
  const layer = createFleetTrackerLayer({
    source: createFleetTrackerSource(),
    overlayHost: {
      setEntries: (sourceId, entries) => {
        overlay.entries = entries;
      },
      setVisible: (sourceId, visible) => {
        overlay.visible = visible;
      },
      clearSource: () => {
        overlay.cleared += 1;
        overlay.entries = [];
      },
      hitTest: (x, y) => hitTest(x, y),
    },
    screenSpaceEventHandlerFactory: () => ({
      setInputAction(callback) {
        clicks.handler = callback;
      },
      destroy() {
        clicks.destroyed += 1;
        clicks.handler = null;
      },
    }),
    picking: {
      resolvePickId: (picked) => picked?.id ?? null,
      isOwnedByOtherLayer: (layerId, pickedId) =>
        String(pickedId).startsWith('other-layer:'),
      registerPickOwner: (layerId, predicate) => owners.set(layerId, predicate),
      unregisterPickOwner: (layerId) => owners.delete(layerId),
    },
    pointer: { isPointerFree: () => true },
    matchMedia: () => ({ matches: false }),
  });
  layer.attachShellServices({
    runNavigation: (navigate) => {
      navigations.push(navigate);
      return navigate();
    },
  });
  layer.init(viewer);
  layer.enable(viewer);
  const click = (ship, lat, lon) => {
    scene.pick = () => ({ id: `fleet-tracker:${ship}` });
    scene.ground = Cesium.Cartesian3.fromDegrees(lon, lat);
    clicks.handler({ position: { x: 10, y: 10 } });
  };
  const card = () => overlay.entries.find((entry) => entry.id.startsWith('card:'));
  return { layer, viewer, sources, overlay, clicks, owners, flights, navigations, scene, click, card };
}

test('panel list items are live: enabled, carrying selection params', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  const { items } = h.layer.getRowControls().list;
  assert.equal(items.length, 9);
  for (const item of items) {
    assert.notEqual(item.disabled, true, `${item.id} is selectable`);
    assert.deepEqual(item.params, { shipId: item.id, focus: true });
  }
  h.layer.destroy(h.viewer);
});

test('each of the 9 ships can be selected from the list: card, focus and active row', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  const week = selectLatestWeek(FLEET_TRACKER_WEEKS);
  assert.equal(week.ships.length, 9);
  for (const ship of week.ships) {
    const item = h.layer
      .getRowControls()
      .list.items.find((entry) => entry.id === ship.id);
    assert.equal(h.layer.setParams(item.params), true);

    const card = h.card();
    assert.equal(card.title, `${ship.ship} (${ship.hull})`);
    assert.equal(card.selected, true);
    // name, group, region and status — and the honest caveat, never a position claim.
    assert.ok(card.details[0].includes(ship.group));
    assert.ok(card.details[0].includes(ship.region));
    assert.match(card.details[0], /Operating|Underway|In port/);
    assert.match(card.details[1], /Approximate region, not an exact position/);

    const controls = h.layer.getRowControls();
    assert.deepEqual(
      controls.list.items.filter((entry) => entry.active).map((entry) => entry.id),
      [ship.id],
    );
    assert.match(controls.info, new RegExp(ship.hull));

    // Focus frames the whole circle at its true size.
    const flight = h.flights.at(-1);
    assert.equal(flight.sphere.radius, ship.radiusNm * 1852);
    assert.equal(h.navigations.length, week.ships.indexOf(ship) + 1);
  }
  h.layer.destroy(h.viewer);
});

test('selection replaces the ship\u2019s own label with its card and thickens only the fill', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  const before = h.overlay.entries.length;
  assert.equal(before, 9);
  h.layer.setParams({ shipId: id('CVN-68') });
  assert.equal(h.overlay.entries.length, 9);
  assert.equal(h.overlay.entries.filter((e) => e.id === id('CVN-68')).length, 0);
  const entity = h.sources[0].entities.values.find(
    (e) => e.id === `fleet-tracker:${id('CVN-68')}`,
  );
  assert.equal(entity.ellipse.semiMajorAxis.getValue(), 150 * 1852);
  h.layer.setParams({ clear: true });
  assert.equal(h.card(), undefined);
  assert.equal(h.overlay.entries.length, 9);
  h.layer.destroy(h.viewer);
});

test('unknown or malformed ship ids are rejected, not ignored', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  assert.equal(h.layer.setParams({ shipId: 'usni-fleet-nope' }), false);
  assert.equal(h.layer.setParams({ shipId: 42 }), false);
  assert.equal(h.card(), undefined);
  h.layer.destroy(h.viewer);
});

test('the pick owner is registered while enabled and recognises only its circles', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  const owns = h.owners.get('fleet-tracker');
  assert.equal(typeof owns, 'function');
  assert.equal(owns(`fleet-tracker:${id('CVN-77')}`), true);
  assert.equal(owns('fleet-tracker:usni-fleet-nope'), false);
  assert.equal(owns('weather-cyclones:AL01'), false);
  assert.equal(owns(id('CVN-77')), false);
  h.layer.disable(h.viewer);
  assert.equal(h.owners.has('fleet-tracker'), false);
  assert.equal(h.clicks.destroyed, 1);
  h.layer.enable(h.viewer);
  assert.equal(h.owners.has('fleet-tracker'), true);
  h.layer.destroy(h.viewer);
  assert.equal(h.owners.has('fleet-tracker'), false);
});

test('clicking a lone circle selects that ship', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  h.click(id('CVN-72'), 47.57, -122.63);
  assert.equal(h.card().title, 'USS Abraham Lincoln (CVN-72)');
  assert.equal(h.layer.getDiagnostics().selectedId, id('CVN-72'));
  assert.deepEqual(h.layer.getDiagnostics().stackIds, [id('CVN-72')]);
  assert.equal(h.flights.length, 0, 'a click selects; it does not move the camera');
  h.layer.destroy(h.viewer);
});

test('the three Arabian Sea ships resolve together and a click cycles through all of them', async () => {
  const h = harness();
  await h.layer.update(h.viewer);

  const seen = [];
  for (let i = 0; i < 4; i++) {
    // The scene pick only ever names the top circle of the stack.
    h.click(id('LHD-8'), 15, 63);
    const card = h.card();
    seen.push(card.title);
    assert.deepEqual(h.layer.getDiagnostics().stackIds, ARABIAN_SEA);
    assert.match(card.details[2], /Ship \d of 3 here\. Click again for the next\./);
    // Every ship in the stack is listed on the card, the selected one marked.
    assert.equal(card.details.filter((line) => /^[▶○] /.test(line)).length, 3);
    assert.equal(card.details.filter((line) => line.startsWith('▶ ')).length, 1);
    assert.ok(card.details.includes(`▶ ${card.title}`));
  }
  assert.deepEqual(seen, [
    'USS George H. W. Bush (CVN-77)',
    'USS Theodore Roosevelt (CVN-71)',
    'USS Makin Island (LHD-8)',
    'USS George H. W. Bush (CVN-77)',
  ]);
  assert.match(h.layer.getRowControls().info, /Ship 1 of 3 here/);
  h.layer.destroy(h.viewer);
});

test('a stack picked from the list reports its place and the next click steps on', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  h.layer.setParams({ shipId: id('CVN-71'), focus: true });
  assert.deepEqual(h.layer.getDiagnostics().stackIds, ARABIAN_SEA);
  assert.match(h.card().details[2], /Ship 2 of 3 here/);
  h.click(id('CVN-77'), 15, 63);
  assert.equal(h.card().title, 'USS Makin Island (LHD-8)');
  h.layer.destroy(h.viewer);
});

test('the two Norfolk ships plus the overlapping Western Atlantic circle cycle together', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  h.click(id('CVN-68'), 36.95, -76.3);
  assert.equal(h.card().title, 'USS Nimitz (CVN-68)');
  assert.deepEqual(h.layer.getDiagnostics().stackIds, NORFOLK_OVERLAP);
  h.click(id('CVN-68'), 36.95, -76.3);
  assert.equal(h.card().title, 'USS Wasp (LHD-1)');
  h.click(id('CVN-68'), 36.95, -76.3);
  assert.equal(h.card().title, 'USS Kearsarge (LHD-3)');
  h.click(id('CVN-68'), 36.95, -76.3);
  assert.equal(h.card().title, 'USS Nimitz (CVN-68)');
  h.layer.destroy(h.viewer);
});

test('clicking the selected ship card steps through a stack and keeps a lone ship selected', async () => {
  const stackHarness = harness({
    hitTest: () => ({ sourceId: 'fleet-tracker', entryId: `card:${id('CVN-77')}` }),
  });
  await stackHarness.layer.update(stackHarness.viewer);
  stackHarness.layer.setParams({ shipId: id('CVN-77') });
  assert.equal(stackHarness.card().interactive, true);
  assert.equal(stackHarness.card().variant, 'selected');
  assert.equal(stackHarness.card().protected, true);
  // Even if the card sits outside the circle (scene pick null), clicking it cycles.
  stackHarness.scene.pick = () => null;
  stackHarness.clicks.handler({ position: { x: 5, y: 5 } });
  assert.equal(stackHarness.card().title, 'USS Theodore Roosevelt (CVN-71)');
  stackHarness.clicks.handler({ position: { x: 5, y: 5 } });
  assert.equal(stackHarness.card().title, 'USS Makin Island (LHD-8)');
  stackHarness.layer.destroy(stackHarness.viewer);

  const loneHarness = harness({
    hitTest: () => ({ sourceId: 'fleet-tracker', entryId: `card:${id('CVN-72')}` }),
  });
  await loneHarness.layer.update(loneHarness.viewer);
  loneHarness.layer.setParams({ shipId: id('CVN-72') });
  loneHarness.scene.pick = () => null;
  loneHarness.clicks.handler({ position: { x: 5, y: 5 } });
  assert.equal(loneHarness.layer.getDiagnostics().selectedId, id('CVN-72'));
  assert.equal(loneHarness.card().title, 'USS Abraham Lincoln (CVN-72)');
  loneHarness.layer.destroy(loneHarness.viewer);
});

test('when the ground point is unavailable the exact stack still resolves whole', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  h.scene.pick = () => ({ id: `fleet-tracker:${id('CVN-71')}` });
  h.scene.ground = undefined;
  h.clicks.handler({ position: { x: 1, y: 1 } });
  assert.deepEqual(h.layer.getDiagnostics().stackIds, ARABIAN_SEA);
  assert.equal(h.card().title, 'USS George H. W. Bush (CVN-77)');
  h.layer.destroy(h.viewer);
});

test('empty space clears the selection; a sibling\u2019s pick or card does not', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  h.layer.setParams({ shipId: id('CVN-77') });

  h.scene.pick = () => ({ id: 'other-layer:contact' });
  h.clicks.handler({ position: { x: 5, y: 5 } });
  assert.ok(h.card(), 'a sibling-owned pick is not empty space');

  h.scene.pick = () => ({ id: `fleet-tracker:${id('CVN-77')}` });
  h.scene.ground = Cesium.Cartesian3.fromDegrees(63, 15);
  h.clicks.handler({ position: { x: 5, y: 5 } }); // moves on within the stack
  const after = h.card().title;
  h.scene.pick = () => ({ id: `fleet-tracker:${id('CVN-77')}` });
  h.clicks.handler({ position: { x: 5, y: 5 } });
  assert.notEqual(h.card().title, after);

  // A painted card of another layer (an AIS vessel) owns a click on it.
  const held = h.layer.getDiagnostics().selectedId;
  const hitHarness = harness({ hitTest: () => ({ sourceId: 'ais-vessels' }) });
  await hitHarness.layer.update(hitHarness.viewer);
  hitHarness.layer.setParams({ shipId: id('CVN-77') });
  hitHarness.scene.pick = () => null;
  hitHarness.clicks.handler({ position: { x: 5, y: 5 } });
  assert.equal(hitHarness.layer.getDiagnostics().selectedId, id('CVN-77'));
  hitHarness.layer.destroy(hitHarness.viewer);

  h.scene.pick = () => null;
  h.clicks.handler({ position: { x: 5, y: 5 } });
  assert.equal(h.card(), undefined);
  assert.equal(h.layer.getDiagnostics().selectedId, null);
  assert.ok(held);
  h.layer.destroy(h.viewer);
});

test('disable drops the selection and the card', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  h.layer.setParams({ shipId: id('LHD-4') });
  h.layer.disable(h.viewer);
  assert.equal(h.layer.getDiagnostics().selectedId, null);
  assert.equal(h.layer.setParams({ shipId: id('LHD-4') }), false);
  h.layer.destroy(h.viewer);
});

test('a refresh keeps a still-listed selection and its stack', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  h.layer.setParams({ shipId: id('CVN-71') });
  await h.layer.update(h.viewer);
  assert.equal(h.layer.getDiagnostics().selectedId, id('CVN-71'));
  assert.deepEqual(h.layer.getDiagnostics().stackIds, ARABIAN_SEA);
  assert.match(h.card().details[2], /Ship 2 of 3/);
  h.layer.destroy(h.viewer);
});

test('findByQuery names the circle for picked-context lookups', async () => {
  const h = harness();
  await h.layer.update(h.viewer);
  const found = h.layer.findByQuery(`fleet-tracker:${id('LHD-4')}`);
  assert.equal(found.name, 'USS Boxer (LHD-4)');
  assert.equal(h.layer.findByQuery('fleet-tracker:nope'), null);
  assert.equal(fleetShipIdFromPickId(`fleet-tracker:${id('LHD-4')}`), id('LHD-4'));
  assert.equal(fleetShipIdFromPickId('fleet-tracker:'), null);
  assert.equal(fleetShipIdFromPickId('fire-perimeter:1'), null);
  h.layer.destroy(h.viewer);
});

test('stack resolution is pure: shared centroids and partial overlaps resolve accurately', () => {
  const circles = buildCircleDescriptors(selectLatestWeek(FLEET_TRACKER_WEEKS));
  const at = (lat, lon) =>
    circlesCoveringPoint(circles, lat, lon).map((circle) => circle.id);
  assert.deepEqual(at(15, 63), ARABIAN_SEA);
  assert.deepEqual(at(36.95, -76.3), NORFOLK_OVERLAP);
  assert.deepEqual(at(35, -70), [id('LHD-3')], 'Western Atlantic centroid outside Norfolk');
  assert.deepEqual(at(47.57, -122.63), [id('CVN-72')]);
  assert.deepEqual(at(-60, 0), [], 'open ocean under no circle');
  // Just inside and just outside the 600 nm rim.
  assert.equal(at(15 + 9.9, 63).length, 3);
  assert.equal(at(15 + 10.1, 63).length, 0);
  assert.deepEqual(circlesCoveringPoint(circles, Number.NaN, 0), []);
});

test('nextInStack starts at the first ship and wraps', () => {
  const ids = ['a', 'b', 'c'];
  assert.equal(nextInStack(ids, null), 'a');
  assert.equal(nextInStack(ids, 'zzz'), 'a');
  assert.equal(nextInStack(ids, 'a'), 'b');
  assert.equal(nextInStack(ids, 'c'), 'a');
  assert.equal(nextInStack([], 'a'), null);
});
