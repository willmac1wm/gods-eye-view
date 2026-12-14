import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIL_GOV_CATEGORY_DISPLAY,
  MIL_GOV_CATEGORY_IDS,
  MIL_GOV_CATEGORY_TIER_KEYS,
  allMilGovCategoriesTracked,
  classifyMilGovCategory,
  noMilGovCategoriesTracked,
  tierForMilGovCategory,
} from './categories.js';
import { DETECTION_THEME_MAP } from '../../overlays/worldOverlayTokens.js';
import {
  DEFAULT_MIL_GOV_CATEGORY_MASK,
  decodeMilGovCategoryMask,
  normalizeMilGovCategoryMask,
} from '../../data/aircraftCategoryMask.js';
import { createMilitaryRegistry } from './classification.js';

test('category mask: the default tracks every category', () => {
  assert.equal(DEFAULT_MIL_GOV_CATEGORY_MASK, 'vglcrstundo');
  const decoded = decodeMilGovCategoryMask(DEFAULT_MIL_GOV_CATEGORY_MASK);
  assert.deepEqual(
    Object.keys(decoded),
    [...MIL_GOV_CATEGORY_IDS],
    'the mask decodes to exactly the category ids, in display order',
  );
  assert.equal(allMilGovCategoriesTracked(decoded), true);
  assert.equal(noMilGovCategoriesTracked(decoded), false);
});

test('category mask: 0 tracks none, partial letters track only their own', () => {
  const none = decodeMilGovCategoryMask('0');
  assert.equal(noMilGovCategoriesTracked(none), true);
  assert.equal(allMilGovCategoriesTracked(none), false);
  const some = decodeMilGovCategoryMask('vr');
  assert.equal(some.vip, true);
  assert.equal(some.isr, true);
  assert.equal(some.tanker, false);
  assert.equal(normalizeMilGovCategoryMask(some), 'vr');
});

test('category mask: a partial object keeps the tracked default for the rest', () => {
  // The panel chips send one-key objects; an unnamed category must stay at
  // its default (tracked), never silently turn off.
  assert.equal(normalizeMilGovCategoryMask({ isr: false }), 'vglcstundo');
  assert.equal(normalizeMilGovCategoryMask({}), 'vglcrstundo');
  assert.equal(
    normalizeMilGovCategoryMask(
      Object.fromEntries(MIL_GOV_CATEGORY_IDS.map((id) => [id, false])),
    ),
    '0',
  );
});

test('category mask: invalid values are rejected whole', () => {
  assert.equal(normalizeMilGovCategoryMask('xyz'), null);
  assert.equal(normalizeMilGovCategoryMask('vgx'), null);
  assert.equal(normalizeMilGovCategoryMask(''), null);
  assert.equal(normalizeMilGovCategoryMask(null), null);
  assert.equal(normalizeMilGovCategoryMask(42), null);
  assert.equal(decodeMilGovCategoryMask('nope'), null);
  assert.equal(decodeMilGovCategoryMask({ vip: true }), null);
});

test('classifier: feed-backed identities win first', () => {
  assert.equal(
    classifyMilGovCategory({ operator: 'United States Coast Guard' }),
    'coast-guard',
  );
  assert.equal(classifyMilGovCategory({ callsign: 'CG6032' }), 'coast-guard');
  assert.equal(
    classifyMilGovCategory({
      operator: 'Federal Bureau of Investigation',
      typeCode: 'C208',
    }),
    'law-enforcement',
  );
  assert.equal(
    classifyMilGovCategory({ callsign: 'FBI402' }),
    'law-enforcement',
  );
});

test('classifier: VIP callsign conventions', () => {
  assert.equal(classifyMilGovCategory({ callsign: 'SAM1234' }), 'vip');
  assert.equal(classifyMilGovCategory({ callsign: 'AF1' }), 'vip');
  assert.equal(classifyMilGovCategory({ callsign: 'VENUS07' }), 'vip');
  assert.equal(classifyMilGovCategory({ callsign: 'EXEC1F' }), 'vip');
});

test('classifier: type-code approximations for ISR, tanker, gunship, drone', () => {
  assert.equal(classifyMilGovCategory({ typeCode: 'R135' }), 'isr');
  assert.equal(classifyMilGovCategory({ typeCode: 'P8' }), 'isr');
  assert.equal(classifyMilGovCategory({ typeCode: 'K35R' }), 'tanker');
  assert.equal(classifyMilGovCategory({ typeCode: 'KC46' }), 'tanker');
  assert.equal(classifyMilGovCategory({ typeCode: 'AC13' }), 'gunship');
  assert.equal(classifyMilGovCategory({ callsign: 'SPOOKY43' }), 'gunship');
  assert.equal(classifyMilGovCategory({ klass: 'uav' }), 'drone');
});

test('classifier: state, government and special-operations heuristics', () => {
  assert.equal(
    classifyMilGovCategory({ callsign: 'FAF4010' }),
    'state-aircraft',
  );
  assert.equal(
    classifyMilGovCategory({ callsign: 'RRR2203' }),
    'state-aircraft',
  );
  assert.equal(classifyMilGovCategory({ callsign: 'PAT327' }), 'government');
  assert.equal(
    classifyMilGovCategory({ operator: 'US Department of State' }),
    'government',
  );
  assert.equal(
    classifyMilGovCategory({
      operator: 'Air Force Special Operations Command',
    }),
    'special-operations',
  );
});

test('classifier: the unclaimed rest is other-military, never a guess', () => {
  // A service-branch operator on an airlifter is not a government flight.
  assert.equal(
    classifyMilGovCategory({
      callsign: 'RCH1815',
      typeCode: 'C17',
      operator: 'United States Air Force',
    }),
    'other-military',
  );
  assert.equal(classifyMilGovCategory({ typeCode: 'F16' }), 'other-military');
  assert.equal(classifyMilGovCategory({}), 'other-military');
  assert.equal(classifyMilGovCategory(), 'other-military');
});

test('category colours: every theme paints every category in its own colour', () => {
  // The colour IS the category signal on the map, in every detection
  // style: a missing or shared tier colour would silently bracket two
  // categories alike. Other Military deliberately has no colour here — it
  // keeps each theme's own `military` colour, as it always has.
  assert.equal(tierForMilGovCategory('other-military'), 'military');
  assert.equal(MIL_GOV_CATEGORY_DISPLAY['other-military'].color, null);
  for (const [name, theme] of Object.entries(DETECTION_THEME_MAP)) {
    const seen = new Set();
    for (const id of MIL_GOV_CATEGORY_IDS) {
      if (id === 'other-military') continue;
      const colour = theme.tiers?.[tierForMilGovCategory(id)];
      assert.equal(
        colour,
        MIL_GOV_CATEGORY_DISPLAY[id].color,
        `${name}: ${id} paints in its category colour`,
      );
      seen.add(colour.toLowerCase());
    }
    assert.equal(
      seen.size,
      MIL_GOV_CATEGORY_TIER_KEYS.length,
      `${name}: every category colour differs`,
    );
  }
});

test('registry: tracked categories default to all, accept masks and objects', () => {
  const registry = createMilitaryRegistry();
  assert.equal(registry.trackedCategoryMask(), 'vglcrstundo');
  assert.equal(registry.isCategoryTracked('isr'), true);

  assert.equal(registry.setTrackedCategories('vr'), true);
  assert.equal(registry.isCategoryTracked('vip'), true);
  assert.equal(registry.isCategoryTracked('tanker'), false);
  assert.deepEqual(
    registry.trackedCategories(),
    decodeMilGovCategoryMask('vr'),
  );

  assert.equal(registry.setTrackedCategories({ tanker: true }), true);
  // Object form: unnamed categories keep the tracked default.
  assert.equal(registry.trackedCategoryMask(), 'vglcrstundo');

  assert.equal(registry.setTrackedCategories('bogus'), false);
  assert.equal(registry.trackedCategoryMask(), 'vglcrstundo');

  registry.dispose();
  assert.equal(registry.trackedCategoryMask(), 'vglcrstundo');
});
