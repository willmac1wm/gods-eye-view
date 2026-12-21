/**
 * The Daily Dispatch — the front-page post written from the twice-daily AI
 * pattern-reasoning pass (server/providers/local/patternReasoning.js,
 * passes at 08:00 and 20:00 America/New_York).
 *
 * Division of labor, deliberately strict: the Gemini pass does the
 * thinking and the writing of the pattern notes (each note is a
 * hypothesis that had to cite evidence ids to survive validation).
 * This module does NO second AI call and invents nothing — it composes
 * the broadcast edition from the pass's own stored notes the moment a
 * new pass lands: the notes are the look back over the previous night
 * or day, and their "watch" lines plus stated confidence are the look
 * ahead at the coming days. Composition is deterministic, so an
 * edition can never say something the eval did not.
 *
 * Storage contracts (both plain JSON under .gev-data, repo-style):
 *  - Reads the pattern store: <patternDir>/notes.json written by the
 *    reasoning service — { notes: [...], lastPassAt, lastPass,
 *    lastAttempt }. lastAttempt is the scheduler's record of its most
 *    recent attempt, ran or not; a pass that never ran (refused,
 *    timed out, missed while the server was down) exists only there.
 *    patternDir = $GEV_PATTERN_DIR or <cwd>/.gev-data/pattern-reasoning
 *    (the same resolution the reasoning service uses).
 *  - Owns the editions store: <broadcastDir>/editions.json —
 *    { editions: [...], lastComposedPassAt, failures: [...],
 *    lastRecordedAttemptAt }.
 *    broadcastDir = $GEV_BROADCAST_DIR or <cwd>/.gev-data/daily-broadcast.
 *    A pass that produces no edition is still marked composed (no
 *    retry loop) but is never swallowed silently: it lands in
 *    `failures` with its reason, and the page shows it.
 *
 * If the reasoning feature is off or has not run, there are simply no
 * editions and the page says so — no placeholder broadcasts, ever.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findWeekdayDateMismatches } from './patternReasoning.js';

export const BROADCAST_EDITIONS_MAX = 60;
export const BROADCAST_FAILURES_MAX = 20;
export const BROADCAST_TICK_MS_DEFAULT = 5 * 60 * 1000;
export const BROADCAST_TIME_ZONE = 'America/New_York';

export const BROADCAST_AI_LABEL =
  "Written from Cape May Dispatch's AI pattern eval (Google Gemini) over the station, alert and incident record. " +
  'Pattern notes are hypotheses with stated confidence — not forecasts of record, and not a substitute for National Weather Service statements.';

export function patternStoreDir(env = process.env) {
  return (
    String(env.GEV_PATTERN_DIR || '').trim() ||
    path.join(process.cwd(), '.gev-data', 'pattern-reasoning')
  );
}

export function broadcastStoreDir(env = process.env) {
  return (
    String(env.GEV_BROADCAST_DIR || '').trim() ||
    path.join(process.cwd(), '.gev-data', 'daily-broadcast')
  );
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** The pattern store's current state, or null when no store exists. */
export function readPatternPass(dir) {
  const file = path.join(dir, 'notes.json');
  if (!fs.existsSync(file)) return null;
  const data = readJson(file, null);
  if (!data || typeof data !== 'object') return null;
  return {
    notes: Array.isArray(data.notes) ? data.notes : [],
    lastPassAt: typeof data.lastPassAt === 'number' ? data.lastPassAt : null,
    lastPass:
      data.lastPass && typeof data.lastPass === 'object' ? data.lastPass : null,
    lastAttempt:
      data.lastAttempt &&
      typeof data.lastAttempt === 'object' &&
      typeof data.lastAttempt.at === 'number'
        ? data.lastAttempt
        : null,
  };
}

/** 'morning' for the 08:00 pass, 'evening' for the 20:00 pass (NY time). */
export function editionKind(passAtMs) {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: BROADCAST_TIME_ZONE,
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(new Date(passAtMs)),
  );
  return hour < 14 ? 'morning' : 'evening';
}

const trunc = (s, n) => {
  const t = String(s ?? '');
  if (t.length <= n) return t;
  const limit = Math.max(0, n - 1);
  if (limit === 0) return '…';
  let cut = t.slice(0, limit);
  const atWordEnd = !t[limit] || /^\s|^[.,;:!?]+(?:\s|$)/.test(t.slice(limit));
  if (!atWordEnd) {
    const ws = cut.search(/\s+\S*$/);
    if (ws > 0) cut = cut.slice(0, ws);
  }
  cut = cut.replace(/[\s,;:\u2013\u2014-]+$/, '');
  if (!cut) cut = t.slice(0, limit).trimEnd();
  return `${cut}…`;
};

/**
 * Compose one edition from a completed pass. Pure: same pass in, same
 * edition out. Returns null when the pass produced no notes — a pass
 * with nothing to say does not become a broadcast.
 */
export function composeEdition({ notes, lastPass, now = Date.now() }) {
  if (!lastPass || typeof lastPass.at !== 'number') return null;
  const passAt = lastPass.at;
  const passNotes = (notes || [])
    .filter((n) => Math.abs(Date.parse(n.generatedAt || '') - passAt) < 1000)
    .filter((n) => n && n.title && n.description)
    // Never publish a note whose explicit weekday+date pair disagrees with
    // the real calendar for this edition's date (Dec 17, 2026 Morning
    // edition asserted "Wednesday, December 17" on a Thursday).
    .filter(
      (n) =>
        findWeekdayDateMismatches(
          `${n.title} ${n.description} ${n.watch || ''}`,
          passAt,
        ).length === 0,
    )
    .sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
  if (!passNotes.length) return null;
  const kind = editionKind(passAt);
  // The roundup leads the recap: it is the window's record (the night
  // that just passed); pattern analysis follows in confidence order.
  const recap = [...passNotes]
    .sort((a, b) => {
      const ra = a.job === 'county-roundup' ? 0 : 1;
      const rb = b.job === 'county-roundup' ? 0 : 1;
      return ra - rb || (b.confidence || 0) - (a.confidence || 0);
    })
    .map((n) => ({
      title: n.title,
      description: n.description,
      confidenceLabel: n.confidenceLabel || null,
      job: n.job || 'general',
    }));
  const ahead = passNotes
    .filter((n) => String(n.watch || '').trim())
    .map((n) => ({
      title: n.title,
      watch: String(n.watch).trim(),
      confidenceLabel: n.confidenceLabel || null,
    }));
  return {
    id: `bcast-${passAt}`,
    kind,
    passAt: new Date(passAt).toISOString(),
    generatedAt: new Date(now).toISOString(),
    headline: passNotes[0].title,
    deck: trunc(passNotes[0].description, 300),
    recap,
    ahead,
    provenance: {
      model: lastPass.model || null,
      notes: passNotes.length,
      costUsd: typeof lastPass.costUsd === 'number' ? lastPass.costUsd : null,
    },
    label: BROADCAST_AI_LABEL,
  };
}

/** Editions store: plain JSON, injectable directory for tests. */
export function createBroadcastStore(dir) {
  const file = path.join(dir, 'editions.json');
  const read = () =>
    readJson(file, {
      editions: [],
      lastComposedPassAt: null,
      failures: [],
      lastRecordedAttemptAt: null,
    });
  return {
    dir,
    listEditions(limit = 20) {
      return (read().editions || []).slice(0, limit);
    },
    latestEdition() {
      return (read().editions || [])[0] || null;
    },
    editionById(id) {
      return (read().editions || []).find((e) => e.id === id) || null;
    },
    lastComposedPassAt() {
      const v = read().lastComposedPassAt;
      return typeof v === 'number' ? v : null;
    },
    markComposed(passAt) {
      const data = read();
      data.lastComposedPassAt = passAt;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    },
    recordEdition(edition, passAt) {
      const data = read();
      const rest = (data.editions || []).filter((e) => e.id !== edition.id);
      data.editions = [edition, ...rest].slice(0, BROADCAST_EDITIONS_MAX);
      data.lastComposedPassAt = passAt;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      return edition;
    },
    listFailures(limit = BROADCAST_FAILURES_MAX) {
      return (read().failures || []).slice(0, limit);
    },
    latestFailure() {
      return (read().failures || [])[0] || null;
    },
    /**
     * Record that a pass produced no edition, and mark it composed in
     * the same write — the tick moves on, but the failure stays on the
     * record with its reason instead of vanishing.
     */
    recordFailure(failure, passAt) {
      const data = read();
      const rest = (data.failures || []).filter((f) => f.passAt !== passAt);
      data.failures = [failure, ...rest].slice(0, BROADCAST_FAILURES_MAX);
      data.lastComposedPassAt = passAt;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      return failure;
    },
    lastRecordedAttemptAt() {
      const v = read().lastRecordedAttemptAt;
      return typeof v === 'number' ? v : null;
    },
    /**
     * Record that a scheduled pass attempt produced no edition
     * because the pass itself did not run (refused, timed out, or
     * missed while the server was down), and advance the attempt
     * marker in the same write. Unlike recordFailure this does NOT
     * touch lastComposedPassAt — no pass exists to mark composed.
     */
    recordAttemptFailure(failure, attemptAt) {
      const data = read();
      const rest = (data.failures || []).filter((f) => f.passAt !== attemptAt);
      data.failures = [failure, ...rest].slice(0, BROADCAST_FAILURES_MAX);
      data.lastRecordedAttemptAt = attemptAt;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      return failure;
    },
    /** Advance the attempt marker without recording a failure (the
     * attempt was already superseded by a later composed pass). */
    markAttemptRecorded(attemptAt) {
      const data = read();
      data.lastRecordedAttemptAt = attemptAt;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    },
  };
}

/**
 * Why a pass produced no edition, in the pass's own terms: the pattern
 * store's lastPass says how many notes survived and — since the pass
 * started keeping them — why the rest were dropped.
 */
function passFailureReason(lastPass) {
  const dropped = (Array.isArray(lastPass?.dropped) ? lastPass.dropped : [])
    .map((d) => String(d?.reason || '').trim())
    .filter(Boolean);
  const base =
    typeof lastPass?.notes === 'number' && lastPass.notes > 0
      ? 'the pass produced notes, but none composed into an edition'
      : 'the pass produced no notes';
  return dropped.length
    ? `${base} (dropped: ${dropped.slice(0, 3).join('; ')})`
    : base;
}

/**
 * One composer tick: if the pattern store holds a completed pass that
 * has not been composed yet, compose and store its edition. Returns the
 * new edition, or null when there is nothing new to publish.
 */
export function composeIfNewPass({ patternDir, store, now = Date.now() }) {
  const pass = readPatternPass(patternDir);
  if (!pass || !pass.lastPassAt || !pass.lastPass) return null;
  if (store.lastComposedPassAt() === pass.lastPassAt) return null;
  const edition = composeEdition({
    notes: pass.notes,
    lastPass: pass.lastPass,
    now,
  });
  if (!edition) {
    // A pass that produced no edition still counts as composed, so the
    // tick does not retry it every few minutes — but the failure is
    // recorded with its reason, never silently swallowed (Dec 16,
    // 2026: the 8 PM pass stored 0 notes and /dispatch kept showing
    // the Morning edition as if the evening had gone fine).
    store.recordFailure(
      {
        passAt: pass.lastPassAt,
        kind: editionKind(pass.lastPassAt),
        reason: passFailureReason(pass.lastPass),
        recordedAt: now,
      },
      pass.lastPassAt,
    );
    return null;
  }
  return store.recordEdition(edition, pass.lastPassAt);
}

/**
 * Why a scheduled pass never ran, in plain terms for the page. The
 * pattern store's lastAttempt carries the scheduler's reason code —
 * patternReasoning.js records one for every scheduled attempt since
 * Dec 17, 2026 (before that, a refused or lost pass left no trace).
 */
export function attemptFailureReason(attempt) {
  const reason = String(attempt?.reason || 'unknown');
  if (reason.startsWith('gemini-http-'))
    return `the AI service answered with an error (HTTP ${reason.slice('gemini-http-'.length)}), so the pass wrote nothing`;
  switch (reason) {
    case 'reply-not-json':
      return 'the AI service returned a reply that was not valid JSON, so no notes could be read';
    case 'pass-timeout':
      return 'the pass began but was cut off at its time limit before it could write anything';
    case 'missed-while-down':
      return 'the server was off or restarting at the scheduled time, so the pass never started';
    case 'feature-daily-cap':
      return 'the daily AI cost cap was already reached, so the pass was skipped';
    case 'not-configured':
      return 'the AI eval is switched on but no API key is configured on the server, so the pass was skipped';
    case 'disabled':
      return 'the AI eval is switched off on the server, so the pass was skipped';
    case 'deps-missing':
      return 'the pass was skipped: the server wiring for it is incomplete (deps-missing)';
    case 'error':
      return `the pass failed before it could write anything${attempt?.error ? `: ${trunc(attempt.error, 200)}` : ''}`;
    default:
      if (
        reason.startsWith('DAILY_') ||
        reason === 'LLM_DISABLED' ||
        reason === 'llm-budget'
      )
        return `the shared AI budget refused the pass (${reason}), so it was skipped`;
      return `the pass did not run (${reason})`;
  }
}

/**
 * One composer tick for pass attempts: if the pattern store's latest
 * scheduled attempt did not run, record it as a broadcast failure so
 * /dispatch says the edition did not publish and why — the same
 * treatment composeIfNewPass gives a noteless pass, extended to
 * passes that never produced a pass record at all. Dec 17, 2026:
 * the 8 AM pass left no trace (no note, no metering, no log line)
 * and the page silently kept presenting the previous Morning
 * edition as current; the check that caught it was a human.
 * An attempt a later composed pass already superseded only advances
 * the marker — its story is history, not news.
 */
export function recordAttemptIfNew({ patternDir, store, now = Date.now() }) {
  const pass = readPatternPass(patternDir);
  const attempt = pass?.lastAttempt;
  if (!attempt || attempt.ran || typeof attempt.at !== 'number') return null;
  if (attempt.at <= (store.lastRecordedAttemptAt() ?? 0)) return null;
  if (attempt.at <= (store.lastComposedPassAt() ?? 0)) {
    store.markAttemptRecorded(attempt.at);
    return null;
  }
  const failure = {
    passAt: attempt.at,
    kind: editionKind(attempt.at),
    reason: attemptFailureReason(attempt),
    recordedAt: now,
    ran: false,
  };
  store.recordAttemptFailure(failure, attempt.at);
  return failure;
}

/**
 * Page status, honestly stated:
 *  - 'live': at least one real edition exists.
 *  - 'waiting': the pattern store exists but no pass has completed
 *    (or its passes produced no notes yet).
 *  - 'off': no pattern store at all — the reasoning feature is not
 *    installed/enabled on this server.
 * `failure` carries the latest recorded pass failure when it is newer
 * than the latest edition — the page shows it instead of presenting
 * the older edition as if it were current.
 */
export function broadcastStatus({ patternDir, store }) {
  const editions = store.listEditions(BROADCAST_EDITIONS_MAX);
  const failure =
    typeof store.latestFailure === 'function' ? store.latestFailure() : null;
  const latestEditionAt = editions.length
    ? Date.parse(editions[0].passAt)
    : null;
  const visibleFailure =
    failure && (latestEditionAt === null || failure.passAt > latestEditionAt)
      ? failure
      : null;
  if (editions.length)
    return { state: 'live', editions, failure: visibleFailure };
  return {
    state: readPatternPass(patternDir) ? 'waiting' : 'off',
    editions: [],
    failure: visibleFailure,
  };
}

export function broadcastTickMs(env = process.env) {
  const n = Number(env.GEV_BROADCAST_TICK_MS);
  return Number.isFinite(n) && n >= 1000 ? n : BROADCAST_TICK_MS_DEFAULT;
}

export function broadcastEnabled(env = process.env) {
  return !/^(0|false|no|off)$/i.test(String(env.GEV_BROADCAST ?? '').trim());
}
