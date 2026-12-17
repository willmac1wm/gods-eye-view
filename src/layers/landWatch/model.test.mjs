import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LAND_CHANGE_CAVEAT,
  LAND_CHARACTER_CLASSES,
  LAND_CHARACTER_DESCRIPTION,
  LANDWATCH_COVERAGE_NOTE,
  LANDWATCH_RECTANGLE,
} from './model.js';
import { createLandCharacterSource } from './source.js';

test('rectangle is the pulled county window, ending west of Ocean City', () => {
  const [west, south, east, north] = LANDWATCH_RECTANGLE;
  assert.ok(Math.abs(west - -75.10081157160305) < 1e-9);
  assert.ok(Math.abs(south - 38.89931854498765) < 1e-9);
  assert.ok(Math.abs(east - -74.59710651458002) < 1e-9);
  assert.ok(Math.abs(north - 39.40070835510282) < 1e-9);
  assert.match(LANDWATCH_COVERAGE_NOTE, /Ocean City/);
});

test('character legend carries the 10 build classes in order', () => {
  assert.equal(LAND_CHARACTER_CLASSES.length, 10);
  assert.equal(LAND_CHARACTER_CLASSES[0].color, '#1f77b4');
  assert.equal(LAND_CHARACTER_CLASSES[9].color, '#17becf');
  assert.match(LAND_CHARACTER_DESCRIPTION, /not a survey or zoning map/);
});

test('change caveat names the v2.1 model bump', () => {
  assert.match(LAND_CHANGE_CAVEAT, /2024→2025/);
  assert.match(LAND_CHANGE_CAVEAT, /v2\.1/);
  assert.match(LAND_CHANGE_CAVEAT, /2017–2024 pairs are clean/);
});

test('bundled source snapshot points at the committed overlay', async () => {
  const snapshot = await createLandCharacterSource().getSnapshot();
  assert.match(snapshot.imageUrl, /land-character-2025\.png$/);
  assert.deepEqual(snapshot.rectangle, [...LANDWATCH_RECTANGLE]);
});
