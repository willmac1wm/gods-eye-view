import assert from 'node:assert/strict';
import test from 'node:test';
import { createFleetTrackerLayer } from './index.js';
import { createFleetTrackerSource } from './source.js';
import { FLEET_TRACKER_CAVEAT } from './records.js';

function harness(source) {
  const sources = [];
  const events = [];
  const visible = [];
  const cleared = [];
  const viewer = {
    dataSources: {
      add(value) {
        sources.push(value);
      },
      remove(value) {
        sources.splice(sources.indexOf(value), 1);
      },
    },
  };
  const layer = createFleetTrackerLayer({
    source,
    overlayHost: {
      setEntries(...args) {
        events.push(args);
      },
      setVisible(...args) {
        visible.push(args);
      },
      clearSource(...args) {
        cleared.push(args);
      },
    },
  });
  layer.init(viewer);
  layer.enable(viewer);
  return { layer, viewer, sources, events, visible, cleared };
}

test('update draws one ellipse per capital ship — circles only, never pins', async () => {
  const h = harness(createFleetTrackerSource());
  assert.equal(await h.layer.update(h.viewer), true);
  assert.equal(h.layer.getStats().count, 9);
  assert.equal(h.layer.getStats().articleDate, '2026-12-14');
  const dataSource = h.sources[0];
  const entities = dataSource.entities.values;
  assert.equal(entities.length, 9);
  for (const entity of entities) {
    assert.ok(entity.ellipse, `${entity.id} renders an ellipse`);
    assert.equal(
      entity.ellipse.semiMajorAxis.getValue(),
      entity.ellipse.semiMinorAxis.getValue(),
      `${entity.id} is a circle, not an oval`,
    );
    assert.ok(entity.ellipse.semiMajorAxis.getValue() > 0);
    // The whole point of the layer: no position marker of any kind.
    assert.equal(entity.point, undefined, `${entity.id} has no point`);
    assert.equal(entity.billboard, undefined, `${entity.id} has no pin`);
    assert.equal(entity.label, undefined, `${entity.id} has no label graphic`);
    assert.equal(entity.model, undefined, `${entity.id} has no model`);
  }
  h.layer.destroy(h.viewer);
});

test('circle radii are the region radii converted from nautical miles', async () => {
  const h = harness(createFleetTrackerSource());
  await h.layer.update(h.viewer);
  const byHull = new Map(
    h.sources[0].entities.values.map((entity) => [
      entity.properties.hull.getValue(),
      entity,
    ]),
  );
  // Arabian Sea region radius is 600 nm = 1,111,200 m.
  assert.equal(
    byHull.get('CVN-77').ellipse.semiMajorAxis.getValue(),
    600 * 1852,
  );
  // Norfolk port circle is 150 nm = 277,800 m — still broad, never a pin.
  assert.equal(byHull.get('CVN-68').ellipse.semiMajorAxis.getValue(), 150 * 1852);
  h.layer.destroy(h.viewer);
});

test('overlay labels and panel controls carry names, caveat and date', async () => {
  const h = harness(createFleetTrackerSource());
  await h.layer.update(h.viewer);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0][0], 'fleet-tracker');
  const entries = h.events[0][1];
  assert.equal(entries.length, 9);
  const bush = entries.find((entry) => entry.title.includes('George H. W. Bush'));
  assert.equal(bush.title, 'USS George H. W. Bush (CVN-77)');
  assert.equal(
    bush.subtitle,
    'Carrier Strike Group 10 · Arabian Sea · Operating',
  );

  const controls = h.layer.getRowControls();
  assert.equal(controls.info, FLEET_TRACKER_CAVEAT);
  assert.match(controls.infoTitle, /2026-12-14/);
  assert.match(controls.infoTitle, /news\.usni\.org/);
  assert.equal(controls.list.items.length, 9);
  const legendCount = controls.legend.reduce((sum, item) => sum + item.count, 0);
  assert.equal(legendCount, 9);
  h.layer.destroy(h.viewer);
});

test('late refresh cannot publish after disable, re-enable, or destroy', async () => {
  const week = {
    articleDate: '2026-12-14',
    articleUrl: 'https://news.usni.org/example',
    caveat: FLEET_TRACKER_CAVEAT,
    notes: null,
    ships: [
      {
        id: 'usni-fleet-2026-12-14-cvn-99',
        ship: 'USS Example',
        hull: 'CVN-99',
        group: 'Independent',
        region: 'Arabian Sea',
        status: 'operating',
        lat: 15,
        lon: 63,
        radiusNm: 600,
        note: null,
      },
    ],
  };
  for (const action of ['disable', 'destroy']) {
    let resolve;
    let signal;
    const h = harness({
      getSnapshot(options) {
        signal = options.signal;
        return new Promise((done) => {
          resolve = done;
        });
      },
    });
    const pending = h.layer.update(h.viewer);
    h.layer[action](h.viewer);
    assert.equal(signal.aborted, true);
    if (action === 'disable') h.layer.enable(h.viewer);
    resolve({ weeks: [week], latest: week, articleDate: week.articleDate });
    assert.equal(await pending, false);
    assert.equal(h.layer.getStats().count, 0);
    assert.equal(h.events.length, 0);
    h.layer.destroy(h.viewer);
  }
});

test('double init throws and destroy clears the overlay source', () => {
  const h = harness(createFleetTrackerSource());
  assert.throws(() => h.layer.init(h.viewer), /already initialized/);
  h.layer.destroy(h.viewer);
  assert.deepEqual(h.cleared.at(-1), ['fleet-tracker']);
  assert.deepEqual(h.visible.at(-1), ['fleet-tracker', false]);
  assert.equal(h.sources.length, 0);
  assert.deepEqual(h.layer.getAnalystRecords(), []);
});

test('analyst records round-trip through the entities as regions', async () => {
  const h = harness(createFleetTrackerSource());
  await h.layer.update(h.viewer);
  const records = h.layer.getAnalystRecords();
  assert.equal(records.length, 9);
  const bush = records.find((record) => record.hull === 'CVN-77');
  assert.equal(bush.id, 'usni-fleet-2026-12-14-cvn-77');
  assert.equal(bush.ship, 'USS George H. W. Bush');
  assert.equal(bush.region, 'Arabian Sea');
  assert.equal(bush.radiusNm, 600);
  assert.ok(Math.abs(bush.lat - 15) < 1e-6);
  assert.ok(Math.abs(bush.lon - 63) < 1e-6);
  h.layer.destroy(h.viewer);
});
