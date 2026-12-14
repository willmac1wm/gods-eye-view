import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GAUGES_PARAMETERS,
  GAUGES_SITES,
  GAUGES_SITES_BY_ID,
} from './sites.js';

test('the USGS registry is exactly the two confirmed-live sites', () => {
  assert.deepEqual(
    GAUGES_SITES.map((site) => site.id),
    ['01411000', '01411300'],
  );
  assert.equal(GAUGES_SITES_BY_ID['01411000'].name, 'Great Egg Harbor River at Folsom, NJ');
  assert.equal(GAUGES_SITES_BY_ID['01411300'].name, 'Tuckahoe River at Head of River, NJ');
});

test('01411320 Ocean City stays excluded: no 00060/00065 latest-continuous data (verified live 2026-12-13)', () => {
  assert.equal(GAUGES_SITES_BY_ID['01411320'], undefined);
  assert.equal(
    GAUGES_SITES.some((site) => site.id === '01411320'),
    false,
  );
});

test('the registry renders discharge and gage height only', () => {
  assert.deepEqual(GAUGES_PARAMETERS, {
    discharge: '00060',
    gageHeight: '00065',
  });
});
