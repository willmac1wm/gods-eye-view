import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FLEET_TRACKER_OVERLAY_COHORT_LIMIT,
  createFleetTrackerOverlayEntry,
  mapAnalystRecord,
  selectFleetTrackerOverlayCohort,
  statusColor,
  statusLabel,
} from './model.js';

const washington = {
  ship: 'USS George Washington',
  hull: 'CVN-73',
  group: 'Carrier Strike Group 5',
  region: 'Arabian Sea',
  status: 'operating',
};

test('overlay entry labels ship + hull, with group, region and status', () => {
  const entry = createFleetTrackerOverlayEntry({
    id: 'usni-fleet-2026-11-16-cvn-73',
    position: { fake: 'cartesian' },
    record: washington,
  });
  assert.equal(entry.title, 'USS George Washington (CVN-73)');
  assert.equal(
    entry.subtitle,
    'Carrier Strike Group 5 · Arabian Sea · Operating',
  );
  assert.equal(entry.variant, 'label');
  assert.equal(entry.interactive, false);
  assert.equal(
    entry.accent,
    statusColor('operating').toCssColorString(),
  );
});

test('statuses have stable labels and colours, with an operating fallback', () => {
  assert.equal(statusLabel('operating'), 'Operating');
  assert.equal(statusLabel('underway'), 'Underway');
  assert.equal(statusLabel('in port'), 'In port');
  assert.equal(statusLabel('something-else'), 'Operating');
  assert.notEqual(
    statusColor('operating').toCssColorString(),
    statusColor('in port').toCssColorString(),
  );
  assert.equal(statusColor(undefined), statusColor('operating'));
});

test('cohort selection caps the limit and ranks at-sea ships first', () => {
  const entries = [
    { id: 'b-port', priority: 1 },
    { id: 'a-sea', priority: 2_000_001 },
    { id: 'c-sea', priority: 2_000_001 },
  ];
  const cohort = selectFleetTrackerOverlayCohort(entries, 2);
  assert.deepEqual(
    cohort.map((entry) => entry.id),
    ['a-sea', 'c-sea'],
  );
  assert.equal(
    selectFleetTrackerOverlayCohort(entries).length,
    Math.min(entries.length, FLEET_TRACKER_OVERLAY_COHORT_LIMIT),
  );
  assert.deepEqual(selectFleetTrackerOverlayCohort(entries, 0), []);
  assert.deepEqual(selectFleetTrackerOverlayCohort(null), []);
});

test('analyst records are plain data: region centroid + radius, no Cesium', () => {
  const record = mapAnalystRecord(
    {
      id: 'usni-fleet-2026-12-14-cvn-77',
      ship: 'USS George H. W. Bush',
      hull: 'CVN-77',
      group: 'Carrier Strike Group 10',
      region: 'Arabian Sea',
      status: 'operating',
      lat: 15,
      lon: 63,
      radiusNm: 600,
      articleDate: '2026-12-14',
    },
    0,
  );
  assert.deepEqual(record, {
    id: 'usni-fleet-2026-12-14-cvn-77',
    ship: 'USS George H. W. Bush',
    hull: 'CVN-77',
    group: 'Carrier Strike Group 10',
    region: 'Arabian Sea',
    status: 'operating',
    lat: 15,
    lon: 63,
    radiusNm: 600,
    articleDate: '2026-12-14',
  });
  const fallback = mapAnalystRecord({}, 3);
  assert.equal(fallback.id, 'usni-fleet-0003');
  assert.equal(fallback.lat, null);
  assert.equal(fallback.radiusNm, null);
});
