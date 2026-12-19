import test from 'node:test';
import assert from 'node:assert/strict';
import {
  heightsArePressure,
  noteFlightLevelRuleChange,
  onFlightLevelRuleChange,
  setFlightLevelRule,
} from './flightLevelRule.js';

test('heights default to pressure altitudes and restore to default on null', (t) => {
  t.after(() => setFlightLevelRule(null));
  assert.equal(heightsArePressure(), true);
  let pressure = false;
  setFlightLevelRule(() => pressure);
  assert.equal(heightsArePressure(), false);
  pressure = true;
  assert.equal(heightsArePressure(), true);
  setFlightLevelRule(() => 'yes');
  assert.equal(heightsArePressure(), false);
  setFlightLevelRule(null);
  assert.equal(heightsArePressure(), true);
});

test('listeners fire only when the rule answer flips and stop after unsubscribe', (t) => {
  const events = [];
  let pressure = true;
  const stop = onFlightLevelRuleChange((now) => events.push(now));
  t.after(() => {
    stop();
    setFlightLevelRule(null);
  });

  setFlightLevelRule(() => pressure);
  assert.deepEqual(events, []);

  pressure = false;
  noteFlightLevelRuleChange();
  assert.deepEqual(events, [false]);

  noteFlightLevelRuleChange();
  assert.deepEqual(events, [false]);

  pressure = true;
  noteFlightLevelRuleChange();
  assert.deepEqual(events, [false, true]);

  stop();
  setFlightLevelRule(() => false);
  assert.deepEqual(events, [false, true]);
});
