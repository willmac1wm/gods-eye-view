/**
 * createSource staleness. Local-feature envelopes are request-driven and
 * disk-cached, so envelope age alone says when a client last asked — not
 * that data went stale. A layer with features keeps the delayed label; a
 * layer with ZERO features keeps its own note as its standing state.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSource } from './core.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const EMPTY_NOTE = 'No sensors reporting near the county — nearest 179 km away';

function source(load) {
  return createSource({
    name: 'core-test',
    source: { name: 'Test' },
    ttlMs: 10,
    staleAfterMs: 20,
    minRetryMs: 1,
    diskName: null,
    load,
  });
}

test('a zero-feature source keeps its own note and is not delayed for age alone', async () => {
  const src = source(async () => ({ features: [], note: EMPTY_NOTE }));
  const first = await src.get();
  assert.equal(first.status, 'live');
  await wait(50);
  const aged = await src.get();
  assert.equal(aged.status, 'live');
  assert.equal(aged.note, EMPTY_NOTE);
  assert.deepEqual(aged.features, []);
});

test('a source with features that goes stale still reads delayed', async () => {
  const src = source(async () => ({
    features: [{ id: 'a' }],
    note: 'fine',
  }));
  await src.get();
  await wait(50);
  const aged = await src.get();
  assert.equal(aged.status, 'delayed');
  assert.match(aged.note, /^Last successful update \d+ min ago/);
  assert.equal(aged.features.length, 1);
});

test('a zero-feature source whose refresh failed still reads delayed', async () => {
  let calls = 0;
  const src = source(async () => {
    calls += 1;
    if (calls > 1) throw new Error('upstream down');
    return { features: [], note: EMPTY_NOTE };
  });
  await src.get();
  await wait(30);
  await src.get(); // kicks the failing refresh
  await wait(30);
  const failed = await src.get();
  assert.equal(failed.status, 'delayed');
  assert.match(failed.note, /latest refresh failed \(upstream down\)/);
});
