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
 *    reasoning service — { notes: [...], lastPassAt, lastPass }.
 *    patternDir = $GEV_PATTERN_DIR or <cwd>/.gev-data/pattern-reasoning
 *    (the same resolution the reasoning service uses).
 *  - Owns the editions store: <broadcastDir>/editions.json —
 *    { editions: [...], lastComposedPassAt }.
 *    broadcastDir = $GEV_BROADCAST_DIR or <cwd>/.gev-data/daily-broadcast.
 *
 * If the reasoning feature is off or has not run, there are simply no
 * editions and the page says so — no placeholder broadcasts, ever.
 */
import fs from 'node:fs';
import path from 'node:path';

export const BROADCAST_EDITIONS_MAX = 60;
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
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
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
  const read = () => readJson(file, { editions: [], lastComposedPassAt: null });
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
  };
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
    // A pass that produced no notes still counts as composed, so the
    // tick does not retry it every few minutes.
    store.markComposed(pass.lastPassAt);
    return null;
  }
  return store.recordEdition(edition, pass.lastPassAt);
}

/**
 * Page status, honestly stated:
 *  - 'live': at least one real edition exists.
 *  - 'waiting': the pattern store exists but no pass has completed
 *    (or its passes produced no notes yet).
 *  - 'off': no pattern store at all — the reasoning feature is not
 *    installed/enabled on this server.
 */
export function broadcastStatus({ patternDir, store }) {
  const editions = store.listEditions(BROADCAST_EDITIONS_MAX);
  if (editions.length) return { state: 'live', editions };
  return {
    state: readPatternPass(patternDir) ? 'waiting' : 'off',
    editions: [],
  };
}

export function broadcastTickMs(env = process.env) {
  const n = Number(env.GEV_BROADCAST_TICK_MS);
  return Number.isFinite(n) && n >= 1000 ? n : BROADCAST_TICK_MS_DEFAULT;
}

export function broadcastEnabled(env = process.env) {
  return !/^(0|false|no|off)$/i.test(String(env.GEV_BROADCAST ?? '').trim());
}
