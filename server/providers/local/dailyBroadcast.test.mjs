import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  attemptFailureReason,
  broadcastStatus,
  composeEdition,
  composeIfNewPass,
  createBroadcastStore,
  editionKind,
  recordAttemptIfNew,
} from './dailyBroadcast.js';
import {
  createBroadcastPageHandler,
  renderBroadcastHtml,
} from './broadcastPage.js';

// A pattern pass in the exact shape the reasoning service stores
// (patternReasoning.js addPass): notes stamped with the pass time,
// lastPass carrying the metering.
const PASS_AT = Date.parse('2026-12-16T13:00:00.000Z'); // 08:00 EST
const NOTES = [
  {
    id: `pn-${PASS_AT}-0`,
    generatedAt: new Date(PASS_AT).toISOString(),
    model: 'gemini-4-carbon',
    title: 'Bay breeze held the coast warmer overnight',
    description:
      'Coastal stations stayed 4-6 degrees above the inland stations after midnight as the bay breeze persisted.',
    confidence: 0.82,
    confidenceLabel: 'high',
    job: 'cape-may-bubble',
    watch: 'Whether the breeze collapses ahead of Thursday\u2019s front.',
    evidence: ['stn:CMAN4', 'stn:KWWD'],
    status: 'hypothesis',
  },
  {
    id: `pn-${PASS_AT}-1`,
    generatedAt: new Date(PASS_AT).toISOString(),
    model: 'gemini-4-carbon',
    title: 'Quiet air picture over the county',
    description: 'No unusual military or medevac activity in the window.',
    confidence: 0.4,
    confidenceLabel: 'low',
    job: 'general',
    watch: '',
    evidence: ['adsb:summary'],
    status: 'hypothesis',
  },
];
const LAST_PASS = {
  at: PASS_AT,
  model: 'gemini-4-carbon',
  notes: 2,
  inputTokens: 5000,
  outputTokens: 900,
  costUsd: 0.038,
};

function tmpDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bcast-'));
  return {
    patternDir: path.join(base, 'pattern'),
    store: createBroadcastStore(path.join(base, 'editions')),
  };
}

function writePass(patternDir, { notes = NOTES, lastPass = LAST_PASS } = {}) {
  fs.mkdirSync(patternDir, { recursive: true });
  fs.writeFileSync(
    path.join(patternDir, 'notes.json'),
    JSON.stringify({ notes, lastPassAt: lastPass.at, lastPass }),
  );
}

test('editionKind splits the day at the two pass times (NY)', () => {
  assert.equal(editionKind(Date.parse('2026-12-16T13:00:00Z')), 'morning');
  assert.equal(editionKind(Date.parse('2026-12-17T01:00:00Z')), 'evening');
});

test('composeEdition leads with the highest-confidence note', () => {
  const e = composeEdition({ notes: NOTES, lastPass: LAST_PASS, now: PASS_AT });
  assert.equal(e.kind, 'morning');
  assert.equal(e.headline, 'Bay breeze held the coast warmer overnight');
  assert.equal(e.recap.length, 2);
  // Only notes with a watch line make the look-ahead section.
  assert.equal(e.ahead.length, 1);
  assert.match(e.ahead[0].watch, /Thursday/);
  assert.equal(e.provenance.notes, 2);
  assert.equal(e.provenance.costUsd, 0.038);
  assert.match(e.label, /hypotheses/);
});

test('composeEdition: the county roundup leads the recap', () => {
  // The roundup is the window's record; it leads "the night just
  // passed" even when a pattern note carries higher confidence. The
  // headline still goes to the highest-confidence note.
  const roundup = {
    id: `pn-${PASS_AT}-2`,
    generatedAt: new Date(PASS_AT).toISOString(),
    model: 'gemini-4-carbon',
    title: 'Overnight in the county',
    description: 'A structure fire in Stone Harbor drew mutual aid.',
    confidence: 0.6,
    confidenceLabel: 'moderate',
    job: 'county-roundup',
    watch: '',
    evidence: ['alert:fw-1'],
    status: 'hypothesis',
  };
  const e = composeEdition({
    notes: [...NOTES, roundup],
    lastPass: { ...LAST_PASS, notes: 3 },
    now: PASS_AT,
  });
  assert.equal(e.recap[0].job, 'county-roundup');
  assert.equal(e.recap[0].title, 'Overnight in the county');
  assert.equal(e.headline, 'Bay breeze held the coast warmer overnight');
});

test('composeEdition is null when the pass produced no notes', () => {
  assert.equal(composeEdition({ notes: [], lastPass: LAST_PASS }), null);
  assert.equal(composeEdition({ notes: NOTES, lastPass: null }), null);
});

test('composeIfNewPass publishes once per pass, then stays quiet', () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  const first = composeIfNewPass({ patternDir, store, now: PASS_AT });
  assert.ok(first && first.id === `bcast-${PASS_AT}`);
  assert.equal(composeIfNewPass({ patternDir, store, now: PASS_AT }), null);
  assert.equal(store.listEditions().length, 1);
});

test('a noteless pass is marked composed without inventing an edition', () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir, { notes: [], lastPass: { ...LAST_PASS, notes: 0 } });
  assert.equal(composeIfNewPass({ patternDir, store, now: PASS_AT }), null);
  assert.equal(store.listEditions().length, 0);
  assert.equal(store.lastComposedPassAt(), PASS_AT);
  // …but the failure is on the record, with its reason — not swallowed.
  const failure = store.latestFailure();
  assert.equal(failure.passAt, PASS_AT);
  assert.equal(failure.kind, 'morning');
  assert.equal(failure.recordedAt, PASS_AT);
  assert.match(failure.reason, /produced no notes/);
  // And the tick does not record it twice.
  assert.equal(composeIfNewPass({ patternDir, store, now: PASS_AT }), null);
  assert.equal(store.listFailures().length, 1);
});

test('a noteless pass records the drop reasons the pass kept', () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir, {
    notes: [],
    lastPass: {
      ...LAST_PASS,
      notes: 0,
      dropped: [
        { reason: 'note "Fog bank" cited evidence not in the summary' },
        { reason: 'reply was not JSON' },
      ],
    },
  });
  assert.equal(composeIfNewPass({ patternDir, store, now: PASS_AT }), null);
  assert.match(
    store.latestFailure().reason,
    /note "Fog bank" cited evidence not in the summary/,
  );
});

// The Dec 16, 2026 shape: a good Morning edition, then the 8 PM pass
// (01:00Z) completes with zero notes.
const EVENING_AT = Date.parse('2026-12-17T01:00:00.000Z'); // 20:00 EST
const EVENING_EMPTY_PASS = {
  at: EVENING_AT,
  model: 'gemini-4-carbon',
  notes: 0,
  inputTokens: 10949,
  outputTokens: 333,
  costUsd: 0.0505,
};

test('broadcastStatus surfaces a failed pass newer than the latest edition', () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  composeIfNewPass({ patternDir, store, now: PASS_AT });
  assert.equal(broadcastStatus({ patternDir, store }).failure, null);
  writePass(patternDir, { notes: [], lastPass: EVENING_EMPTY_PASS });
  composeIfNewPass({ patternDir, store, now: EVENING_AT });
  const status = broadcastStatus({ patternDir, store });
  assert.equal(status.state, 'live');
  assert.equal(status.editions.length, 1);
  assert.equal(status.failure.passAt, EVENING_AT);
  assert.equal(status.failure.kind, 'evening');
});

test('a later successful pass supersedes the recorded failure', () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir, { notes: [], lastPass: EVENING_EMPTY_PASS });
  composeIfNewPass({ patternDir, store, now: EVENING_AT });
  assert.equal(broadcastStatus({ patternDir, store }).failure.passAt, EVENING_AT);
  const NEXT_AT = Date.parse('2026-12-17T13:00:00.000Z'); // next 08:00 EST
  const nextNotes = NOTES.map((n, i) => ({
    ...n,
    id: `pn-${NEXT_AT}-${i}`,
    generatedAt: new Date(NEXT_AT).toISOString(),
  }));
  writePass(patternDir, {
    notes: nextNotes,
    lastPass: { ...LAST_PASS, at: NEXT_AT },
  });
  composeIfNewPass({ patternDir, store, now: NEXT_AT });
  const status = broadcastStatus({ patternDir, store });
  assert.equal(status.state, 'live');
  assert.equal(status.failure, null);
  assert.equal(status.editions[0].passAt, new Date(NEXT_AT).toISOString());
});

test('broadcastStatus is honest about off / waiting / live', () => {
  const { patternDir, store } = tmpDirs();
  assert.equal(broadcastStatus({ patternDir, store }).state, 'off');
  writePass(patternDir, { notes: [], lastPass: { ...LAST_PASS, notes: 0 } });
  assert.equal(broadcastStatus({ patternDir, store }).state, 'waiting');
  writePass(patternDir);
  composeIfNewPass({ patternDir, store, now: PASS_AT });
  const live = broadcastStatus({ patternDir, store });
  assert.equal(live.state, 'live');
  assert.equal(live.editions.length, 1);
});

function req(url, { method = 'GET' } = {}) {
  const stream = Readable.from([]);
  stream.method = method;
  stream.url = url;
  stream.headers = {};
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function res() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers || {};
    },
    end(chunk) {
      if (chunk) this.body += chunk;
    },
  };
}

test('the front page renders the edition as a newspaper, AI-labelled', async () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  composeIfNewPass({ patternDir, store, now: PASS_AT });
  const handler = createBroadcastPageHandler({ patternDir, store });
  const r = res();
  assert.equal(await handler(req('/broadcast'), r), true);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /The Daily Dispatch/);
  assert.match(r.body, /Morning Edition/);
  assert.match(r.body, /Bay breeze held the coast warmer overnight/);
  assert.match(r.body, /The night just passed/);
  assert.match(r.body, /The days ahead/);
  assert.match(r.body, /hypotheses with stated confidence/);
  assert.doesNotMatch(r.body, /\{"title"/);
});

test('the front page shows the failed pass above the previous edition', async () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  composeIfNewPass({ patternDir, store, now: PASS_AT });
  writePass(patternDir, {
    notes: [],
    lastPass: {
      ...EVENING_EMPTY_PASS,
      dropped: [{ reason: 'note "Fog bank" cited evidence not in the summary' }],
    },
  });
  composeIfNewPass({ patternDir, store, now: EVENING_AT });
  const handler = createBroadcastPageHandler({ patternDir, store });
  const r = res();
  assert.equal(await handler(req('/dispatch'), r), true);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Evening edition did not publish/);
  assert.match(r.body, /cited evidence not in the summary/);
  assert.match(r.body, /most recent one that did publish/);
  // The notice sits above the previous edition, not in place of it.
  assert.ok(
    r.body.indexOf('Evening edition did not publish') <
      r.body.indexOf('Bay breeze held the coast warmer overnight'),
  );
});

test('with no editions the page says why instead of inventing copy', async () => {
  const { patternDir, store } = tmpDirs();
  const handler = createBroadcastPageHandler({ patternDir, store });
  const r = res();
  await handler(req('/broadcast'), r);
  assert.match(r.body, /No edition yet/);
  assert.match(r.body, /not running on this server yet/);
});

test('the /dispatch alias serves the same front page', async () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  composeIfNewPass({ patternDir, store, now: PASS_AT });
  const handler = createBroadcastPageHandler({ patternDir, store });
  const r = res();
  assert.equal(await handler(req('/dispatch'), r), true);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /The Daily Dispatch/);
  assert.match(r.body, /Morning Edition/);
});

test('the handler leaves other paths alone and refuses POST', async () => {
  const { patternDir, store } = tmpDirs();
  const handler = createBroadcastPageHandler({ patternDir, store });
  assert.equal(await handler(req('/property'), res()), false);
  const r = res();
  assert.equal(await handler(req('/broadcast', { method: 'POST' }), r), true);
  assert.equal(r.statusCode, 405);
});

test('renderBroadcastHtml escapes note text', () => {
  const e = composeEdition({
    notes: [{ ...NOTES[0], title: '<script>alert(1)</script>' }],
    lastPass: LAST_PASS,
    now: PASS_AT,
  });
  const html = renderBroadcastHtml({
    status: { state: 'live', editions: [e] },
    edition: e,
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
});

// ------------------------------------------- pass attempts (Dec 17) ----
// A scheduled pass that never ran used to leave no trace anywhere.
// The pattern store now records every attempt; the composer turns a
// failed attempt into the same page-visible failure a noteless pass
// gets, exactly once.

function writeAttempt(patternDir, attempt, { notes = [], lastPass = null } = {}) {
  fs.mkdirSync(patternDir, { recursive: true });
  fs.writeFileSync(
    path.join(patternDir, 'notes.json'),
    JSON.stringify({
      notes,
      lastPassAt: lastPass ? lastPass.at : null,
      lastPass,
      lastAttempt: attempt,
    }),
  );
}

test('attemptFailureReason: scheduler codes become plain language', () => {
  assert.match(attemptFailureReason({ reason: 'gemini-http-503' }), /HTTP 503/);
  assert.match(
    attemptFailureReason({ reason: 'reply-not-json' }),
    /not valid JSON/i,
  );
  assert.match(
    attemptFailureReason({ reason: 'missed-while-down' }),
    /never started/,
  );
  assert.match(attemptFailureReason({ reason: 'pass-timeout' }), /cut off/);
  assert.match(
    attemptFailureReason({ reason: 'feature-daily-cap' }),
    /cost cap/,
  );
  assert.match(attemptFailureReason({ reason: 'DAILY_USD_CAP' }), /budget/);
  assert.match(attemptFailureReason({ reason: 'error', error: 'boom' }), /boom/);
  assert.match(attemptFailureReason({ reason: 'something-new' }), /something-new/);
});

test('recordAttemptIfNew: a refused attempt becomes a page failure, once', async () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  composeIfNewPass({ patternDir, store, now: PASS_AT });
  writeAttempt(
    patternDir,
    { at: EVENING_AT, ran: false, reason: 'gemini-http-429', error: null, notes: null },
    { notes: NOTES, lastPass: LAST_PASS },
  );
  const failure = recordAttemptIfNew({ patternDir, store, now: EVENING_AT });
  assert.equal(failure.kind, 'evening');
  assert.equal(failure.ran, false);
  assert.match(failure.reason, /HTTP 429/);
  // Recorded once: the next tick does not duplicate it.
  assert.equal(recordAttemptIfNew({ patternDir, store, now: EVENING_AT }), null);
  assert.equal(store.listFailures().length, 1);
  // No pass existed, so the composed marker stays on the real pass.
  assert.equal(store.lastComposedPassAt(), PASS_AT);
  const status = broadcastStatus({ patternDir, store });
  assert.equal(status.failure?.reason, failure.reason);
  const handler = createBroadcastPageHandler({ patternDir, store });
  const r = res();
  assert.equal(await handler(req('/dispatch'), r), true);
  assert.match(r.body, /Evening edition did not publish/);
  assert.match(r.body, /produced no edition/);
  assert.match(r.body, /HTTP 429/);
  assert.match(r.body, /most recent one that did publish/);
});

test('recordAttemptIfNew: a completed attempt records nothing', () => {
  const { patternDir, store } = tmpDirs();
  writeAttempt(patternDir, {
    at: PASS_AT,
    ran: true,
    reason: null,
    error: null,
    notes: 0,
  });
  assert.equal(recordAttemptIfNew({ patternDir, store, now: PASS_AT }), null);
  assert.equal(store.latestFailure(), null);
  assert.equal(store.lastRecordedAttemptAt(), null);
});

test('recordAttemptIfNew: an attempt superseded by a composed pass only advances the marker', () => {
  const { patternDir, store } = tmpDirs();
  const eveningNote = {
    ...NOTES[0],
    id: `pn-${EVENING_AT}-0`,
    generatedAt: new Date(EVENING_AT).toISOString(),
  };
  const eveningPass = {
    at: EVENING_AT,
    model: 'gemini-4-carbon',
    notes: 1,
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0.001,
  };
  // The morning attempt was refused; the evening pass composed fine.
  // By the time a tick sees both, the refusal is history, not news.
  writeAttempt(
    patternDir,
    { at: PASS_AT, ran: false, reason: 'gemini-http-500', error: null, notes: null },
    { notes: [eveningNote], lastPass: eveningPass },
  );
  composeIfNewPass({ patternDir, store, now: EVENING_AT });
  assert.equal(store.lastComposedPassAt(), EVENING_AT);
  assert.equal(recordAttemptIfNew({ patternDir, store, now: EVENING_AT }), null);
  assert.equal(store.latestFailure(), null);
  assert.equal(store.lastRecordedAttemptAt(), PASS_AT);
});

test('composeEdition: rejects a note asserting a wrong weekday for the edition date', () => {
  const DEC17_AT = Date.parse('2026-12-17T13:00:00.000Z'); // Thu Dec 17, 2026 08:00 EST
  const badRoundup = {
    id: `pn-${DEC17_AT}-0`,
    generatedAt: new Date(DEC17_AT).toISOString(),
    model: 'gemini-4-carbon',
    title: 'Overnight and into Wednesday, December 17',
    description: 'Crews battled a fire in Stone Harbor overnight.',
    confidence: 0.9,
    confidenceLabel: 'high',
    job: 'county-roundup',
    watch: '',
    evidence: ['alert:fw-1'],
    status: 'hypothesis',
  };
  const goodNote = {
    id: `pn-${DEC17_AT}-1`,
    generatedAt: new Date(DEC17_AT).toISOString(),
    model: 'gemini-4-carbon',
    title: 'Overnight into Thursday, December 17',
    description:
      'A Route 9 crash in Middle Township drew EMS at 1:45 a.m. Thursday, December 17.',
    confidence: 0.75,
    confidenceLabel: 'high',
    job: 'county-roundup',
    watch: '',
    evidence: ['alert:fw-2'],
    status: 'hypothesis',
  };
  const pass = { ...LAST_PASS, at: DEC17_AT, notes: 2 };

  // When a bad-weekday note is the only note, no edition is composed.
  assert.equal(
    composeEdition({
      notes: [badRoundup],
      lastPass: { ...pass, notes: 1 },
      now: DEC17_AT,
    }),
    null,
  );
  // When both exist, only the calendar-accurate note composes into the edition.
  const edition = composeEdition({
    notes: [badRoundup, goodNote],
    lastPass: pass,
    now: DEC17_AT,
  });
  assert.ok(edition);
  assert.equal(edition.headline, 'Overnight into Thursday, December 17');
  assert.equal(edition.recap.length, 1);
  assert.doesNotMatch(JSON.stringify(edition), /Wednesday, December 17/);
});

test('dispatch page renders inside the shared dark-brand shell with masthead, artwork, and nav/footer chrome', async () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  composeIfNewPass({ patternDir, store, now: PASS_AT });
  const handler = createBroadcastPageHandler({ patternDir, store });
  const r = res();
  assert.equal(await handler(req('/dispatch'), r), true);
  assert.equal(r.statusCode, 200);
  // Shared site header/nav & footer chrome from servicePageShell
  assert.match(r.body, /<header class="site">/);
  assert.match(r.body, /<a class="brand" href="\/home">/);
  assert.match(r.body, /lh-beams/);
  assert.match(r.body, /<nav class="site-nav" aria-label="Site navigation">/);
  assert.match(
    r.body,
    /<a href="\/dispatch" aria-current="page" class="active">Daily Brief<\/a>/,
  );
  assert.match(r.body, /<footer class="site-footer">/);
  assert.match(r.body, /always dial 9-1-1/);
  // Brand palette (teal, hot pink, electric blue on dark)
  assert.match(r.body, /--bg:\s*#0a0e17/);
  assert.match(r.body, /--teal:\s*#3fd0c8/);
  assert.match(r.body, /--accent:\s*#38bdf8/);
  assert.match(r.body, /--pink:\s*#ff4fa3/);
  // Hero artwork slot for Daily Brief
  assert.match(
    r.body,
    /data-artwork-slot="daily-brief-hero"><img src="\/artwork\/daily-brief\.webp" alt="[^"]{20,}" width="1200" height="750" fetchpriority="high" decoding="async">/,
  );
  // Newspaper identity preserved word-for-word inside chrome
  assert.match(r.body, /<p class="paper">The Daily Dispatch<\/p>/);
  assert.match(
    r.body,
    /<p class="tag">Cape May County · Morning &amp; Evening Editions<\/p>/,
  );
  assert.match(r.body, /Cape May County, N\.J\. —/);
  assert.match(
    r.body,
    /Written from Cape May Dispatch&#39;s AI pattern eval \(Google Gemini\) over the station, alert and incident record\./,
  );
  assert.match(
    r.body,
    /Pattern notes are hypotheses with stated confidence — not forecasts of record, and not a substitute for National Weather Service statements\./,
  );
  assert.match(
    r.body,
    /The eval's evidence and reasoning stay in the pattern notes; this page adds no facts of its own\./,
  );
  // Zero inline/client scripts and zero external hotlinks
  assert.doesNotMatch(r.body, /<script\b/i);
  assert.doesNotMatch(r.body, /<img[^>]+src="https?:/i);
});

test('earlier-edition view on /dispatch and /broadcast renders in the same chrome with archive highlight', async () => {
  const { patternDir, store } = tmpDirs();
  writePass(patternDir);
  const first = composeIfNewPass({ patternDir, store, now: PASS_AT });
  const eveningNotes = [
    {
      ...NOTES[0],
      id: `pn-${EVENING_AT}-0`,
      generatedAt: new Date(EVENING_AT).toISOString(),
      title: 'Evening tide pushed water into back-bay streets',
      description: 'Light onshore breeze stacked the evening high tide.',
      watch: 'Watch tomorrow morning high tide along the back bays.',
    },
  ];
  writePass(patternDir, {
    notes: eveningNotes,
    lastPass: { ...LAST_PASS, at: EVENING_AT, notes: 1 },
  });
  const second = composeIfNewPass({ patternDir, store, now: EVENING_AT });
  const handler = createBroadcastPageHandler({ patternDir, store });

  for (const route of ['/dispatch', '/broadcast']) {
    const r = res();
    assert.equal(
      await handler(req(`${route}?edition=${encodeURIComponent(first.id)}`), r),
      true,
    );
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /<nav class="site-nav"/);
    assert.match(r.body, /<footer class="site-footer">/);
    assert.match(r.body, /Bay breeze held the coast warmer overnight/);
    assert.match(r.body, /<h2>Earlier editions<\/h2>/);
    assert.match(
      r.body,
      /class="archive-current"[^>]*><strong>[^<]+Morning<\/strong> \(this edition\)/,
    );
    assert.match(r.body, new RegExp(`/dispatch\\?edition=${second.id}`));
  }
});

test('did-not-publish notice without any prior edition renders cleanly in the new chrome', async () => {
  const { patternDir, store } = tmpDirs();
  writeAttempt(patternDir, {
    at: EVENING_AT,
    ran: false,
    reason: 'reply-not-json',
    error: null,
    notes: null,
  });
  recordAttemptIfNew({ patternDir, store, now: EVENING_AT });
  const handler = createBroadcastPageHandler({ patternDir, store });
  const r = res();
  assert.equal(await handler(req('/dispatch'), r), true);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /<header class="site">/);
  assert.match(r.body, /<footer class="site-footer">/);
  assert.match(r.body, /<section class="card notice" role="status">/);
  assert.match(r.body, /Evening edition did not publish/);
  assert.match(r.body, /not valid JSON/);
  assert.match(r.body, /No edition has published yet\./);
  assert.match(r.body, /No edition yet/);
});

test('composeEdition: long deck truncates at a word boundary, never mid-word', () => {
  const words = Array.from(
    { length: 60 },
    (_, i) => `boardwalk${String(i).padStart(2, '0')}`,
  );
  const longDescription = words.join(' ');
  assert.ok(longDescription.length > 300);

  const edition = composeEdition({
    notes: [{ ...NOTES[0], description: longDescription }],
    lastPass: LAST_PASS,
    now: PASS_AT,
  });
  assert.ok(edition);
  assert.ok(edition.deck.length <= 300);
  assert.ok(edition.deck.endsWith('…'));
  const keptWords = edition.deck.slice(0, -1).split(' ');
  const lastWord = keptWords[keptWords.length - 1];
  assert.match(lastWord, /^boardwalk\d{2}$/);
  assert.equal(lastWord, words[keptWords.length - 1]);
  // Full story in recap stays untouched.
  assert.equal(edition.recap[0].description, longDescription);
});
