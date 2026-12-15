import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FLEET_TRACKER_CAVEAT,
  FLEET_TRACKER_WEEKS,
  METERS_PER_NAUTICAL_MILE,
  buildCircleDescriptors,
  fleetRecordId,
  hullSlug,
  nauticalMilesToMeters,
  normalizeShipRecord,
  normalizeSnapshotBundle,
  normalizeWeekSnapshot,
  selectLatestWeek,
} from './records.js';

test('the bundled snapshots load: five weeks, oldest to newest', () => {
  assert.equal(FLEET_TRACKER_WEEKS.length, 5);
  assert.deepEqual(
    FLEET_TRACKER_WEEKS.map((week) => week.articleDate),
    ['2026-11-16', '2026-11-23', '2026-11-30', '2026-12-07', '2026-12-14'],
  );
  for (const week of FLEET_TRACKER_WEEKS) {
    assert.ok(week.ships.length > 0, `${week.articleDate} has ships`);
    assert.equal(week.caveat, FLEET_TRACKER_CAVEAT);
    assert.match(week.articleUrl, /^https:\/\/news\.usni\.org\//);
  }
});

test('latest-week selection picks the newest date regardless of order', () => {
  const latest = selectLatestWeek(FLEET_TRACKER_WEEKS);
  assert.equal(latest.articleDate, '2026-12-14');
  assert.equal(latest.ships.length, 9);
  const shuffled = [...FLEET_TRACKER_WEEKS].reverse();
  assert.equal(selectLatestWeek(shuffled).articleDate, '2026-12-14');
  assert.equal(selectLatestWeek([]), null);
  assert.equal(selectLatestWeek(null), null);
});

test('nautical miles convert to metres at the exact 1852 definition', () => {
  assert.equal(METERS_PER_NAUTICAL_MILE, 1852);
  assert.equal(nauticalMilesToMeters(1), 1852);
  assert.equal(nauticalMilesToMeters(600), 1_111_200);
  assert.equal(nauticalMilesToMeters(150), 277_800);
  assert.equal(nauticalMilesToMeters(0), 0);
  assert.equal(nauticalMilesToMeters(Number.NaN), null);
  assert.equal(nauticalMilesToMeters('600'), null);
});

test('record ids follow usni-fleet-<date>-<hull-slug>', () => {
  assert.equal(hullSlug('CVN-73'), 'cvn-73');
  assert.equal(hullSlug('LHA-7'), 'lha-7');
  assert.equal(
    fleetRecordId('2026-12-14', 'CVN-73'),
    'usni-fleet-2026-12-14-cvn-73',
  );
});

test('every ship in the latest week becomes a circle descriptor, never a point', () => {
  const latest = selectLatestWeek(FLEET_TRACKER_WEEKS);
  const descriptors = buildCircleDescriptors(latest);
  assert.equal(descriptors.length, latest.ships.length);
  for (const circle of descriptors) {
    assert.equal(circle.shape, 'circle');
    assert.ok(Number.isFinite(circle.lat) && Number.isFinite(circle.lon));
    assert.ok(circle.radiusNm > 0);
    assert.equal(circle.radiusM, circle.radiusNm * 1852);
    assert.ok(circle.radiusM > 0);
    // A circle descriptor carries a radius and no point geometry at all.
    assert.equal(circle.point, undefined);
    assert.equal(circle.marker, undefined);
  }
  assert.deepEqual(buildCircleDescriptors(null), []);
  assert.deepEqual(buildCircleDescriptors({}), []);
});

test('validation skips unusable records instead of guessing', () => {
  const base = {
    ship: 'USS Example',
    hull: 'CVN-99',
    group: 'Carrier Strike Group 1',
    region: 'Arabian Sea',
    status: 'operating',
    center_lat: 15,
    center_lon: 63,
    radius_nm: 600,
  };
  assert.ok(normalizeShipRecord(base, '2026-12-14'));
  // Missing or out-of-range geometry: skipped, never repaired by guessing.
  assert.equal(
    normalizeShipRecord({ ...base, center_lat: undefined }, '2026-12-14'),
    null,
  );
  assert.equal(
    normalizeShipRecord({ ...base, center_lat: 91 }, '2026-12-14'),
    null,
  );
  assert.equal(
    normalizeShipRecord({ ...base, center_lon: -181 }, '2026-12-14'),
    null,
  );
  assert.equal(
    normalizeShipRecord({ ...base, radius_nm: 0 }, '2026-12-14'),
    null,
  );
  assert.equal(
    normalizeShipRecord({ ...base, radius_nm: -5 }, '2026-12-14'),
    null,
  );
  // Not a capital ship hull: skipped.
  assert.equal(
    normalizeShipRecord({ ...base, hull: 'DDG-79' }, '2026-12-14'),
    null,
  );
  assert.equal(
    normalizeShipRecord({ ...base, ship: '' }, '2026-12-14'),
    null,
  );
  assert.equal(normalizeShipRecord(null, '2026-12-14'), null);
});

test('week normalization drops bad ships and rejects unusable weeks', () => {
  const week = normalizeWeekSnapshot({
    article_date: '2026-12-14',
    article_url: 'https://news.usni.org/example',
    ships: [
      {
        ship: 'USS Example',
        hull: 'LHD-1',
        region: 'Norfolk, Va.',
        status: 'in port',
        center_lat: 36.95,
        center_lon: -76.3,
        radius_nm: 150,
      },
      { ship: 'USS Broken', hull: 'CVN-1' },
    ],
  });
  assert.equal(week.ships.length, 1);
  assert.equal(week.ships[0].group, 'Independent');
  assert.equal(normalizeWeekSnapshot({ article_date: 'Dec 14' }), null);
  assert.equal(normalizeWeekSnapshot({ article_date: '2026-12-14' }), null);
  assert.equal(
    normalizeWeekSnapshot({ article_date: '2026-12-14', ships: [] }),
    null,
  );
});

test('bundle normalization dedupes by date and sorts ascending', () => {
  const raw = (date) => ({
    article_date: date,
    ships: [
      {
        ship: 'USS Example',
        hull: 'CVN-99',
        center_lat: 0,
        center_lon: 0,
        radius_nm: 100,
      },
    ],
  });
  const weeks = normalizeSnapshotBundle({
    weeks: [raw('2026-12-14'), raw('2026-11-16'), raw('2026-12-14')],
  });
  assert.deepEqual(
    weeks.map((week) => week.articleDate),
    ['2026-11-16', '2026-12-14'],
  );
  assert.deepEqual(normalizeSnapshotBundle(null), []);
  assert.deepEqual(normalizeSnapshotBundle({}), []);
});
