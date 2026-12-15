import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  sortSourceSnapshots,
  sourceDisplayState,
  sourceHealthHtml,
  sourceHealthSummary,
} from './sourceHealth.js';

const NOW = 1_700_000_000_000;
const snap = (over) => ({
  id: 'x',
  name: 'Layer X',
  enabled: true,
  feedState: 'nominal',
  source: 'Example',
  count: 10,
  lastUpdate: NOW - 60_000,
  ageSec: 60,
  ageLabel: '1m ago',
  error: null,
  ...over,
});

test('a dead source reads FAILED with its reason and never-loaded age', () => {
  const dead = snap({
    name: 'Dead Feed',
    feedState: 'unavailable',
    count: 0,
    lastUpdate: null,
    ageSec: null,
    ageLabel: null,
    error: 'upstream 503',
  });
  assert.equal(sourceDisplayState(dead), 'unavailable');
  const html = sourceHealthHtml([dead], { now: NOW });
  assert.match(html, /FAILED/);
  assert.match(html, /Dead Feed/);
  assert.match(html, /upstream 503/);
  assert.match(html, /never loaded/);
  assert.match(html, /1 of 1 sources need a look/);
});

test('a stalled feed reads STALE with the age of its last success', () => {
  const stale = snap({
    name: 'Slow Feed',
    feedState: 'stale',
    lastUpdate: NOW - 7_200_000,
    ageSec: 7200,
    ageLabel: '2h ago',
  });
  const html = sourceHealthHtml([stale], { now: NOW });
  assert.match(html, /STALE/);
  assert.match(html, /last success 2h ago/);
});

test('on-but-silent is flagged NO DATA YET — the OSM Places shape', () => {
  const silent = snap({
    name: 'OSM Places',
    feedState: 'nominal',
    count: 0,
    lastUpdate: null,
    ageSec: null,
    ageLabel: null,
  });
  assert.equal(sourceDisplayState(silent), 'nodata');
  const html = sourceHealthHtml([silent], { now: NOW });
  assert.match(html, /NO DATA YET/);
  assert.match(html, /nothing has arrived and no error was reported/);
});

test('healthy and off sources read plainly and sort below the trouble', () => {
  const ok = snap({ name: 'Good Feed' });
  const off = snap({ name: 'Off Feed', enabled: false, feedState: 'off' });
  const dead = snap({
    name: 'Dead Feed',
    feedState: 'unavailable',
    error: 'down',
    count: 0,
    lastUpdate: null,
    ageSec: null,
    ageLabel: null,
  });
  assert.equal(sourceDisplayState(ok), 'nominal');
  assert.equal(sourceDisplayState(off), 'off');
  const sorted = sortSourceSnapshots([ok, off, dead]);
  assert.deepEqual(
    sorted.map((s) => s.name),
    ['Dead Feed', 'Good Feed', 'Off Feed'],
  );
  assert.deepEqual(sourceHealthSummary([ok, off, dead]), {
    attention: 1,
    ok: 1,
    off: 1,
    total: 3,
  });
  const html = sourceHealthHtml([ok, off], { now: NOW });
  assert.match(html, /All 1 running sources report healthy\. 1 off\./);
});

test('record text is escaped, not injected', () => {
  const evil = snap({
    name: '<script>alert(1)</script>',
    error: '<b>boom</b>',
  });
  const html = sourceHealthHtml([evil], { now: NOW });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<b>boom</b>'));
});
