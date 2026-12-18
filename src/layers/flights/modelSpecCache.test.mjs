/**
 * Model-spec caching (ported from upstream PR #2512): civil/military model
 * specs and their `${url}@${scale}` identity keys are read from cached map
 * entries / nested maps instead of allocating fresh objects or template strings
 * on every ask.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import {
  AIRCRAFT_CLASS_LABELS,
  CLASS_MODEL_REAL,
} from '../../data/aircraftClass.js';
import {
  aircraftSpecCacheEntry,
  civilAircraftModelSpec,
  modelSpecKey,
} from './modelSpec.js';
import { createRendering as createCivilRendering } from './rendering.js';
import { createRendering as createMilitaryRendering } from '../military/rendering.js';

const ALL_CLASSES = Object.keys(AIRCRAFT_CLASS_LABELS);

function fakeServices() {
  return {
    militaryRegistry: { isMilitaryIcao: () => false },
    aircraftPresentation: {
      tr3bIconKind: (_icao, klass) => klass,
      isTr3b: () => false,
    },
    camera: { trackedModelScaleForPixelCap: ({ baseScale }) => baseScale },
    focus: {
      focusNowMs: (ms) => ms,
      getFocusTarget: () => null,
      nearFarScalarValueAtDistance: () => 1,
      advanceProjectedSpriteFocus: () => ({ factor: 0 }),
    },
    recession: {
      applyAircraftBillboardTreatment: () => ({
        alpha: 1,
        factors: { scale: 1 },
      }),
      applyAircraftModelTreatment: () => {},
    },
  };
}

function makeRenderer(factory) {
  const flightState = {
    _specCache: new Map(),
    records: { data: new Map(), missingPolls: new Map() },
  };
  return {
    flightState,
    rendering: factory({
      flightState,
      services: fakeServices(),
      parts: {},
      layer: {},
      resolveAsset: (url) => url,
    }),
  };
}

test('civilAircraftModelSpec caches frozen specs per class and handles edge inputs', () => {
  const fallback = civilAircraftModelSpec('');
  assert.ok(Object.isFrozen(fallback));
  assert.equal(civilAircraftModelSpec(undefined), fallback);
  assert.equal(civilAircraftModelSpec(null), fallback);

  for (const klass of ALL_CLASSES) {
    const first = civilAircraftModelSpec(klass);
    const second = civilAircraftModelSpec(klass);
    assert.equal(first, second, `${klass}: returns the same cached spec`);
    assert.ok(Object.isFrozen(first), `${klass}: spec is frozen`);
    if (Object.hasOwn(CLASS_MODEL_REAL, klass)) {
      assert.equal(first.url, CLASS_MODEL_REAL[klass].url);
      assert.equal(first.scale, 1);
    }
  }

  // Prototype property names must not match Object.prototype methods.
  for (const protoKey of ['toString', 'constructor', 'valueOf']) {
    const spec = civilAircraftModelSpec(protoKey);
    assert.equal(spec.url, fallback.url);
    assert.equal(spec.scale, fallback.scale);
  }

  // Symbols and non-strings never throw.
  const symSpec = civilAircraftModelSpec(Symbol('airliner'));
  assert.equal(symSpec.url, fallback.url);
  assert.equal(symSpec.scale, fallback.scale);
  assert.equal(civilAircraftModelSpec(42).url, fallback.url);
});

test('aircraftSpecCacheEntry reads stateful toString inputs once and keeps distinct keys apart', () => {
  const cache = new Map();
  let calls = 0;
  const stateful = {
    toString() {
      calls += 1;
      return calls === 1 ? 'helicopter' : 'light';
    },
  };
  const entry = aircraftSpecCacheEntry(cache, stateful);
  assert.equal(calls, 1, 'toString evaluated once');
  assert.equal(entry.classKey, 'helicopter');
  assert.equal(aircraftSpecCacheEntry(cache, 'helicopter'), entry);
  assert.notEqual(aircraftSpecCacheEntry(cache, 'light'), entry);

  // Nullish inputs normalize to the empty-string slot.
  const emptyEntry = aircraftSpecCacheEntry(cache, '');
  assert.equal(aircraftSpecCacheEntry(cache, undefined), emptyEntry);
  assert.equal(aircraftSpecCacheEntry(cache, null), emptyEntry);

  // Symbol input does not throw.
  const symEntry = aircraftSpecCacheEntry(cache, Symbol('test'));
  assert.equal(symEntry.classKey, 'Symbol(test)');
});

test('modelSpecKey caches url/scale pairs through nested maps without throwing on edge inputs', () => {
  for (const klass of ALL_CLASSES) {
    const spec = civilAircraftModelSpec(klass);
    const expected = `${spec.url}@${spec.scale}`;
    assert.equal(modelSpecKey(spec), expected);
    assert.equal(modelSpecKey(spec), expected);
  }

  // Nested map handles `@` characters and non-string/Symbol values safely.
  assert.equal(modelSpecKey({ url: '/models/a@1', scale: 2 }), '/models/a@1@2');
  assert.equal(
    modelSpecKey({ url: '/models/a', scale: '1@2' }),
    '/models/a@1@2',
  );
  assert.equal(
    modelSpecKey({ url: Symbol('u'), scale: Symbol('s') }),
    'Symbol(u)@Symbol(s)',
  );
  assert.equal(modelSpecKey(null), '@');
});

test('civil and military renderers cache specs and keys with single stateful-toString evaluation', () => {
  const civil = makeRenderer(createCivilRendering);
  const military = makeRenderer(createMilitaryRendering);

  for (const klass of [
    ...ALL_CLASSES,
    '',
    null,
    undefined,
    'unknown',
    Symbol('x'),
  ]) {
    const cSpec1 = civil.rendering._modelSpec(klass);
    const cSpec2 = civil.rendering._modelSpec(klass);
    assert.equal(cSpec1, cSpec2);
    assert.equal(cSpec1, civilAircraftModelSpec(klass));
    assert.equal(
      civil.rendering._specKeyFor(klass),
      `${cSpec1.url}@${cSpec1.scale}`,
    );

    const mSpec1 = military.rendering._modelSpec(klass);
    const mSpec2 = military.rendering._modelSpec(klass);
    assert.equal(mSpec1, mSpec2);
    assert.ok(Object.isFrozen(mSpec1));
    assert.equal(
      military.rendering._specKeyFor(klass),
      `${mSpec1.url}@${mSpec1.scale}`,
    );
  }

  // Stateful toString evaluated once per lookup in both layers.
  let civilCalls = 0;
  const civilStateful = {
    toString() {
      civilCalls += 1;
      return civilCalls === 1 ? 'bizjet' : 'light';
    },
  };
  assert.equal(
    civil.rendering._modelSpec(civilStateful),
    civilAircraftModelSpec('bizjet'),
  );
  assert.equal(civilCalls, 1);

  let milCalls = 0;
  const milStateful = {
    toString() {
      milCalls += 1;
      return milCalls === 1 ? 'helicopter' : 'fastjet';
    },
  };
  assert.equal(
    military.rendering._modelSpec(milStateful).url,
    CLASS_MODEL_REAL.helicopter.url,
  );
  assert.equal(milCalls, 1);
});

test('repeated model spec and spec-key asks allocate under 1 B per ask', async () => {
  const civil = makeRenderer(createCivilRendering);
  const military = makeRenderer(createMilitaryRendering);
  const inputs = [...ALL_CLASSES, '', undefined, null, 'unknown'];

  // Warm the caches once.
  for (const klass of inputs) {
    const spec = civilAircraftModelSpec(klass);
    modelSpecKey(spec);
    civil.rendering._modelSpec(klass);
    civil.rendering._specKeyFor(klass);
    military.rendering._modelSpec(klass);
    military.rendering._specKeyFor(klass);
  }

  const asked = new Int32Array(1);
  const pass = () => {
    for (let i = 0; i < inputs.length; i++) {
      const k = inputs[i];
      const spec = civilAircraftModelSpec(k);
      if (
        spec.url &&
        modelSpecKey(spec) &&
        civil.rendering._modelSpec(k).url &&
        civil.rendering._specKeyFor(k) &&
        military.rendering._modelSpec(k).url &&
        military.rendering._specKeyFor(k)
      ) {
        asked[0] += 6;
      }
    }
  };

  for (let f = 0; f < 500; f++) pass();
  asked[0] = 0;

  const session = new Session();
  session.connect();
  await session.post('HeapProfiler.enable');
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: 16,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  for (let f = 0; f < 4000; f++) pass();
  const { profile } = await session.post('HeapProfiler.stopSampling');
  session.disconnect();

  let bytes = 0;
  const sum = (node) => {
    bytes += node.selfSize;
    for (const child of node.children ?? []) sum(child);
  };
  sum(profile.head);

  assert.equal(asked[0], 4000 * inputs.length * 6);
  const perAsk = bytes / asked[0];
  assert.ok(perAsk < 1, `${perAsk.toFixed(2)} B an ask`);
});
