/**
 * AI pattern reasoning — scheduled Gemini passes over the fused local
 * picture (Local conditions + sidecar alerts + station weather series).
 *
 * Two passes a day (08:00 and 20:00 America/New_York, configurable). Each
 * pass assembles a compact, evidence-labelled summary of the window since
 * the previous pass (default 14 h look-back: the 12 h gap plus a 2 h seam
 * overlap), sends it to Google's Gemini reasoning model, and stores the
 * resulting PATTERN NOTES. A note is a HYPOTHESIS: it must cite evidence
 * ids from the summary (a note citing an unknown id is dropped), it is
 * labelled as AI-generated wherever it is shown, and it is never merged
 * into incident facts or published anywhere automatically.
 *
 * Relationship to the sidecar's ai_situation.py: that module is a fixed
 * rule forecaster (three rules compute numbers; the LLM only drafts the
 * wording) plus retrieval Q&A over the sidecar's own snapshots. This
 * service is the open-ended counterpart on the Node side — it reasons
 * across the fused Local picture (including the named jobs below)
 * and keeps its notes separate from the forecaster's predictions. The
 * two share the Gemini key and the global LLM budget discipline
 * (src/publicExposure.mjs: GEV_LLM_DISABLED + daily caps).
 *
 * The named jobs (William, 2026-12-14; roundup added 2026-12-16):
 *  - FRONT PASSAGE: a wind shift + pressure trough + temp/dewpoint
 *    change arriving at the western/northern stations (Millville, ACY)
 *    before the coastal ones (Cape May County, CMAN4), timing cited
 *    per station.
 *  - THE CAPE MAY BUBBLE: during precipitation/storm events, the coastal
 *    stations diverging from inland (inland snow/rain/storms while the
 *    Cape stays dry or warmer, or cells weaken at the bay). A bubble
 *    note must cite readings from BOTH sides — enforced in validation.
 *  - COUNTY ROUNDUP: The Daily Dispatch's record of the window — significant
 *    local incidents (Fire Wire / scanner) and notable ADS-B watcher
 *    activity, each cited. Added when the first live edition (Dec 16,
 *    2026) came out as a single weather note: the pass's original rules
 *    forbade restating single feed items, so the county's own record
 *    never reached the Dispatch. The roundup is that record, and the
 *    incident list now ranks local streams ahead of global ACARS noise
 *    so the county's events reach the model at all.
 *    note must cite readings from BOTH sides — enforced in validation.
 *
 * Cost discipline: the feature ships DISABLED by default
 * (GEV_PATTERN_REASONING_ENABLED). It reads the same global caps as chat
 * (admitLlmRequest / noteLlmUsage) and adds its own daily dollar cap
 * (GEV_PATTERN_DAILY_USD_CAP, default $1/day). At the design caps
 * (~6,000 input tokens, 3,072 output tokens incl. thinking, two passes a
 * day) the realistic cost is ~$0.09–$0.13/day, worst case ~$0.17/day.
 * No key or switch off → a clean disabled/not-configured envelope and
 * every test still passes. NO live Gemini call happens unless a pass is
 * due, enabled, keyed and under every cap.
 *
 * Self-repair (Dec 18, 2026; parse failures added Dec 21, 2026):
 * a scheduled pass that is REFUSED by Gemini (HTTP 429/503 — the
 * Dec 17, 2026 evening slot died on a single 429 when the configured
 * model's per-day free-tier bucket was empty, and a one-shot manual
 * retry 2.5 h later hit the same wall) OR whose completed reply
 * cannot be parsed as JSON ("reply was not JSON" — the Dec 18, 2026
 * 8:00 AM slot spent $0.1051 and dropped its reply as non-JSON,
 * leaving no Morning edition until a manual pass succeeded 30 min
 * later) no longer ends the slot. The scheduler retries the primary
 * model with backoff inside a bounded window after the slot, then
 * makes ONE attempt on a fallback model (GEMINI_PATTERN_FALLBACK_
 * MODEL — quotas are per model, so one model's empty bucket is
 * usually not the other's), and only when every attempt fails posts
 * one flag to the Dispatch Slack channel (inert unless a bot token
 * is configured) and lets the /dispatch failure notice stand. Every
 * attempt is recorded in the pattern store with the model it used.
 * A pass that parses fine and legitimately yields 0 notes is NOT
 * retried. The daily dollar cap binds across all attempts combined —
 * each attempt re-checks the same metering the first one did, and a
 * budget refusal stops the ladder like any non-retryable outcome.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSource, fetchJson, fetchText, num } from './core.js';
import { parseMesonetStations } from './mesonet.js';
import { admitLlmRequest, noteLlmUsage } from '../../../src/publicExposure.mjs';

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());

function envNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Comma-separated millisecond delays from env; anything unusable
 * falls back to the default ladder. Capped at 6 rungs so a typo
 * cannot build an all-day retry loop. */
function parseRetryDelaysMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '')
    return [...PATTERN_RETRY_DELAYS_MS_DEFAULT];
  const parts = String(raw)
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return parts.length
    ? parts.slice(0, 6)
    : [...PATTERN_RETRY_DELAYS_MS_DEFAULT];
}

export const PATTERN_PARSE_FAILURE_REASON = 'reply-not-json';
const PARSE_FAILURE_DROP_REASON = 'reply was not JSON';

/**
 * Is this pass result a Gemini refusal the self-repair ladder may
 * retry? Only the two transient/quota statuses: 429 (rate limit /
 * quota bucket) and 503 (service unavailable). Everything else —
 * a completed pass, the daily cap, the shared LLM budget, a config
 * refusal, a timeout — ends the ladder where it stands.
 */
export function isRetryableRefusal(result) {
  return /^gemini-http-(429|503)$/.test(String(result?.reason || ''));
}

/**
 * Did a completed pass fail because the model's reply could not be
 * parsed as JSON ("reply was not JSON")? A pass that parsed fine and
 * legitimately yielded 0 notes — or whose notes were dropped for
 * citation/weekday validation — is NOT a parse failure.
 */
export function isParseFailure(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.reason === PATTERN_PARSE_FAILURE_REASON) return true;
  if (Array.isArray(result.notes) && result.notes.length > 0) return false;
  const dropped = Array.isArray(result.dropped) ? result.dropped : [];
  return dropped.some((d) => d?.reason === PARSE_FAILURE_DROP_REASON);
}

/**
 * Should the scheduled-pass self-repair ladder retry this outcome?
 * Covers both transient Gemini refusals (HTTP 429/503) and completed
 * passes whose model reply failed JSON parsing ("reply was not JSON").
 * Everything else — a valid-JSON pass (including 0 notes), the daily
 * cap, the shared LLM budget, a config refusal, a timeout, or any
 * other HTTP/runtime failure — ends the ladder immediately.
 */
export function isRetryablePassFailure(result) {
  return isRetryableRefusal(result) || isParseFailure(result);
}

export const PATTERN_MODEL_DEFAULT = 'gemini-4-carbon';
export const PATTERN_MAX_INPUT_TOKENS = 6000;
export const PATTERN_MAX_OUTPUT_TOKENS = 3072;
export const PATTERN_DAILY_USD_CAP_DEFAULT = 1;
export const PATTERN_LOOKBACK_HOURS_DEFAULT = 14;
export const PATTERN_PASS_TIMES_DEFAULT = ['08:00', '20:00'];
/** A scheduled pass that has not settled by this deadline is cut off
 * and recorded as timed out (the evidence fetches carry their own
 * ~20 s timeouts and the model call 120 s; this is the outer bound
 * that keeps one stuck pass from silently eating the slot). */
export const PATTERN_PASS_DEADLINE_MS_DEFAULT = 5 * 60 * 1000;
/** At install, a missed slot this recent is reconstructed with a
 * catch-up pass; an older miss is recorded, not rebuilt. */
export const PATTERN_CATCHUP_WINDOW_MS_DEFAULT = 2 * 3600 * 1000;
/** The model a refused slot falls back to for one last attempt.
 * Quotas are per model (the Dec 17, 2026 429 named a per-day,
 * per-model free-tier bucket), so the fallback is the OTHER lite:
 * when the primary's bucket is the empty one, the fallback's
 * usually is not — and it refills daily either way. Env-driven
 * (GEMINI_PATTERN_FALLBACK_MODEL) because the primary itself is
 * chosen by env and has been switched by hand once already. */
export const PATTERN_FALLBACK_MODEL_DEFAULT = 'gemini-3.5-flash-lite';
/** Backoff ladder for a refused scheduled pass: retry the primary
 * model at +5, +15 and +30 minutes (attempts land at +0, +5, +20,
 * +50 minutes — the whole window is under an hour, far inside the
 * 12 h gap between slots), then one fallback-model attempt. Worst
 * case added cost on a refusal day: 3 extra calls in the usual
 * ~$0.05 class, and only on days a refusal happens at all. */
export const PATTERN_RETRY_DELAYS_MS_DEFAULT = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
];
/** Where the all-attempts-refused flag goes (Slack channel id for
 * #cape-may-dispatch). The post itself is inert unless
 * GEV_PATTERN_SLACK_BOT_TOKEN is configured. */
export const PATTERN_SLACK_CHANNEL_DEFAULT = 'C0CSCCV3SNN';
export const PATTERN_TIME_ZONE = 'America/New_York';
export const PATTERN_NOTES_RETENTION_DAYS = 14;
export const PATTERN_NOTES_MAX = 90;
export const PATTERN_NOTES_PER_PASS_MAX = 5;
export const PATTERN_NOTE_DESCRIPTION_MAX = 2400;
export const PATTERN_DROPPED_REASONS_MAX = 10;
/** Maximum age (from event time to pass time) for an incident, news
 * item, or scanner call to enter the roundup's fresh-incident set.
 * Older events that resurface via aggregators or alert-sync refreshes
 * must not be framed as "overnight" or edition-day news. */
export const ROUNDUP_FRESH_MAX_AGE_MS = 24 * 3600 * 1000;

/** USD per 1M tokens, from Google's pricing page (checked 2026-12-14).
 * Output includes thinking tokens (they bill at the output rate). An
 * unlisted model is priced as Carbon — the most expensive — so the cap
 * math never under-counts. */
export const MODEL_PRICES_USD_PER_MILLION = {
  'gemini-4-carbon': { input: 4, output: 20 },
  'gemini-4-neon': { input: 3, output: 15 },
};

export function estimateCostUsd(usage, model) {
  const price =
    MODEL_PRICES_USD_PER_MILLION[model] ||
    MODEL_PRICES_USD_PER_MILLION[PATTERN_MODEL_DEFAULT];
  return (
    (Math.max(0, usage?.inputTokens || 0) / 1_000_000) * price.input +
    (Math.max(0, usage?.outputTokens || 0) / 1_000_000) * price.output
  );
}

/** Rough token estimate (chars / 4) — the same order of magnitude the
 * budget code uses; the summary cap is enforced against this. */
export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

export function patternConfig(env = process.env) {
  const enabled = truthy(env.GEV_PATTERN_REASONING_ENABLED);
  const llmDisabled = truthy(env.GEV_LLM_DISABLED);
  const apiKey = String(env.GEMINI_API_KEY || '').trim();
  const times = String(env.GEV_PATTERN_TIMES || '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => /^\d{1,2}:\d{2}$/.test(t));
  const config = {
    enabled,
    llmDisabled,
    apiKey,
    model:
      String(env.GEMINI_PATTERN_MODEL || '').trim() || PATTERN_MODEL_DEFAULT,
    fallbackModel:
      String(env.GEMINI_PATTERN_FALLBACK_MODEL ?? '').trim() ||
      PATTERN_FALLBACK_MODEL_DEFAULT,
    retryDelaysMs: parseRetryDelaysMs(env.GEV_PATTERN_RETRY_DELAYS_MS),
    dailyUsdCap: envNumber(
      env.GEV_PATTERN_DAILY_USD_CAP,
      PATTERN_DAILY_USD_CAP_DEFAULT,
    ),
    passDeadlineMs: Math.max(
      1000,
      envNumber(
        env.GEV_PATTERN_PASS_DEADLINE_MS,
        PATTERN_PASS_DEADLINE_MS_DEFAULT,
      ),
    ),
    lookbackHours: Math.min(
      48,
      Math.max(
        1,
        envNumber(
          env.GEV_PATTERN_LOOKBACK_HOURS,
          PATTERN_LOOKBACK_HOURS_DEFAULT,
        ),
      ),
    ),
    times: times.length ? times : [...PATTERN_PASS_TIMES_DEFAULT],
    maxInputTokens: PATTERN_MAX_INPUT_TOKENS,
    maxOutputTokens: PATTERN_MAX_OUTPUT_TOKENS,
  };
  config.state =
    !enabled || llmDisabled ? 'disabled' : !apiKey ? 'not-configured' : 'ready';
  return config;
}

// ------------------------------------------------------------ NY time ----
// The pass clock is America/New_York wall time. Offset math follows the
// mesonet.js two-pass method, so a DST transition inside the window
// cannot skew a slot.
const nyFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: PATTERN_TIME_ZONE,
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function nyParts(utcMs) {
  const parts = Object.fromEntries(
    nyFormat
      .formatToParts(new Date(utcMs))
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, Number(p.value)]),
  );
  return { ...parts, hour: parts.hour % 24 };
}

function nyOffsetMs(utcMs) {
  const p = nyParts(utcMs);
  const asUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

const nyDateTimeFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: PATTERN_TIME_ZONE,
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZoneName: 'short',
});

const nyDateOnlyFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: PATTERN_TIME_ZONE,
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric',
});

/** Deterministic "Thursday, December 17, 2026" in America/New_York. */
export function formatNyDate(utcMs) {
  return Number.isFinite(utcMs)
    ? nyDateOnlyFormat.format(new Date(utcMs))
    : null;
}

/** Deterministic "Thursday, December 17, 2026 at 8:00 AM EST" in America/New_York. */
export function formatNyDateTime(utcMs) {
  return Number.isFinite(utcMs)
    ? nyDateTimeFormat.format(new Date(utcMs))
    : null;
}

/** UTC ms for a New York wall-clock time (two-pass, DST-safe). */
export function nyWallToUtcMs({ year, month, day, hour = 0, minute = 0 }) {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  let utc = naive - nyOffsetMs(naive);
  utc = naive - nyOffsetMs(utc);
  return utc;
}

/** The next pass slot strictly after `nowMs`, in New York wall time. */
export function nextPassAt(nowMs, times = PATTERN_PASS_TIMES_DEFAULT) {
  const slots = [...times].sort();
  const p = nyParts(nowMs);
  const candidates = [];
  for (const t of slots) {
    const [hour, minute] = t.split(':').map(Number);
    candidates.push(
      nyWallToUtcMs({ year: p.year, month: p.month, day: p.day, hour, minute }),
    );
  }
  const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  const [hour, minute] = slots[0].split(':').map(Number);
  candidates.push(
    nyWallToUtcMs({
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour,
      minute,
    }),
  );
  return Math.min(...candidates.filter((c) => c > nowMs));
}

/** The most recent pass slot at or before `nowMs`, in New York wall time. */
export function lastScheduledSlotAt(nowMs, times = PATTERN_PASS_TIMES_DEFAULT) {
  const slots = [...times].sort();
  const p = nyParts(nowMs);
  const candidates = [];
  for (const dayShift of [0, -1]) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + dayShift));
    for (const t of slots) {
      const [hour, minute] = t.split(':').map(Number);
      candidates.push(
        nyWallToUtcMs({
          year: d.getUTCFullYear(),
          month: d.getUTCMonth() + 1,
          day: d.getUTCDate(),
          hour,
          minute,
        }),
      );
    }
  }
  const past = candidates.filter((c) => c <= nowMs);
  return past.length ? Math.max(...past) : null;
}

/**
 * What install should do about the most recent slot that has already
 * passed: 'catch-up' (run the pass now) when the slot is recent and
 * neither a completed pass nor a recorded attempt covers it;
 * 'record' (write the miss down, run nothing) when it is too old to
 * reconstruct; 'none' when the slot is already covered. Pure — the
 * scheduler acts on the verdict. Before this existed, a slot missed
 * while the service was down left no trace anywhere: the restarted
 * process simply armed for the next slot (Dec 17, 2026: the 08:00
 * slot fell four minutes after a deploy restart and the miss was
 * only caught by a human checking the page).
 */
export function missedSlotAction({
  now,
  times = PATTERN_PASS_TIMES_DEFAULT,
  lastPassAt = null,
  lastAttemptAt = null,
  catchupWindowMs = PATTERN_CATCHUP_WINDOW_MS_DEFAULT,
} = {}) {
  const slot = lastScheduledSlotAt(now, times);
  if (slot === null) return { action: 'none', slot: null };
  if (typeof lastPassAt === 'number' && lastPassAt >= slot)
    return { action: 'none', slot };
  if (typeof lastAttemptAt === 'number' && lastAttemptAt >= slot)
    return { action: 'none', slot };
  return now - slot <= catchupWindowMs
    ? { action: 'catch-up', slot }
    : { action: 'record', slot };
}

// ------------------------------------------------------- station series ----
// The front/bubble jobs need a short time series per station, not just
// the latest reading the display sources keep. All three feeds below are
// keyless public data already catalogued in DATA_SOURCES.md; the history
// forms of the same endpoints are used, nothing new is scraped.

export const METAR_STATIONS = ['KMIV', 'KACY', 'KWWD'];
export const MESONET_STATION_IDS = ['296', '148', '261'];
/** The station line, inland → coast (fronts cross it west/north first). */
export const STATION_LINE = [
  { id: 'KMIV', label: 'Millville (KMIV)', side: 'inland' },
  { id: 'KACY', label: 'Atlantic City Intl (KACY)', side: 'inland' },
  { id: 'mesonet:296', label: 'Woodbine Mesonet', side: 'inland' },
  { id: 'mesonet:148', label: 'Cape May Court House Mesonet', side: 'coast' },
  { id: 'mesonet:261', label: 'West Cape May Mesonet', side: 'coast' },
  { id: 'KWWD', label: 'Cape May County Airport (KWWD)', side: 'coast' },
  { id: 'CMAN4', label: 'Cape May C-MAN (CMAN4)', side: 'coast' },
];
const INLAND_IDS = new Set(
  STATION_LINE.filter((s) => s.side === 'inland').map((s) => `wx:${s.id}`),
);
const COAST_IDS = new Set(
  STATION_LINE.filter((s) => s.side === 'coast').map((s) => `wx:${s.id}`),
);

const cToF1 = (c) =>
  num(c) === null ? null : Math.round(((num(c) * 9) / 5 + 32) * 10) / 10;

/** aviationweather.gov METAR rows (ids+hours form) → per-station series. */
export function parseMetarHistory(rows, stations = METAR_STATIONS) {
  const out = {};
  for (const id of stations) out[id] = [];
  for (const r of rows || []) {
    const id = String(r?.icaoId || '');
    if (!out[id]) continue;
    const obsMs = r.obsTime ? r.obsTime * 1000 : Date.parse(r.reportTime || '');
    if (!Number.isFinite(obsMs)) continue;
    out[id].push({
      at: new Date(obsMs).toISOString(),
      windDirDeg: typeof r.wdir === 'number' ? r.wdir : num(r.wdir),
      windKt: num(r.wspd),
      gustKt: num(r.wgst),
      tempF: cToF1(r.temp),
      dewpointF: cToF1(r.dewp),
      pressureHpa: num(r.altim),
      presentWeather: r.wxString ? String(r.wxString) : null,
      flightCategory: r.fltCat || null,
    });
  }
  for (const id of stations)
    out[id].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return out;
}

/**
 * NDBC 5-day file (stdmet columns, newest first) → ascending series.
 * CMAN4 carries NO dewpoint in this product — the parser never emits
 * one, so the summary cannot imply a coastal dewpoint series.
 */
export function parseNdbcSeries(text, { sinceMs = 0 } = {}) {
  const lines = String(text || '')
    .split('\n')
    .filter((l) => l.trim());
  if (lines.length < 3) return [];
  const header = lines[0].replace(/^#/, '').trim().split(/\s+/);
  const points = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('#')) continue;
    const cols = line.trim().split(/\s+/);
    if (cols.length < header.length - 2) continue;
    const f = Object.fromEntries(
      header.map((h, i) => [h, cols[i] === 'MM' ? null : cols[i]]),
    );
    const t = Date.UTC(+f.YY, +f.MM - 1, +f.DD, +f.hh, +f.mm);
    if (!Number.isFinite(t) || t < sinceMs) continue;
    points.push({
      at: new Date(t).toISOString(),
      windDirDeg: num(f.WDIR),
      windKt:
        num(f.WSPD) === null
          ? null
          : Math.round(num(f.WSPD) * 1.94384 * 10) / 10,
      pressureHpa: num(f.PRES),
      airTempF: cToF1(f.ATMP),
      waterTempF: cToF1(f.WTMP),
      pressureTendencyHpa: num(f.PTDY),
    });
  }
  return points.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * NJWxNet snapshots (newest-first list of GeoJSON FeatureCollections, as
 * the maplayers index serves them) → per-station series. Pressure is
 * converted inHg → hPa so it can be compared with the METAR/NDBC series.
 */
export function parseMesonetSeries(snapshots) {
  const byId = {};
  for (const id of MESONET_STATION_IDS) byId[id] = [];
  for (const snap of snapshots || []) {
    for (const f of parseMesonetStations(snap)) {
      if (!byId[f.stationId] || !f.observedAt) continue;
      const r = f.reading || {};
      byId[f.stationId].push({
        at: f.observedAt,
        tempF: r.tempF ?? null,
        dewpointF: r.dewpointF ?? null,
        pressureHpa:
          r.pressureInHg === null || r.pressureInHg === undefined
            ? null
            : Math.round(r.pressureInHg * 33.8639 * 10) / 10,
        windDirDeg: r.windDirDeg ?? null,
        windMph: r.windMph ?? null,
        gustMph: r.gustMph ?? null,
        precip1hIn: r.precip1hIn ?? null,
      });
    }
  }
  for (const id of MESONET_STATION_IDS) {
    const seen = new Set();
    byId[id] = byId[id]
      .filter((p) => (seen.has(p.at) ? false : seen.add(p.at)))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  return byId;
}

export async function fetchMetarHistory({
  fetchJsonImpl = fetchJson,
  hours = 14,
} = {}) {
  const rows = await fetchJsonImpl(
    `https://aviationweather.gov/api/data/metar?ids=${METAR_STATIONS.join(',')}&format=json&hours=${Math.ceil(hours)}`,
  );
  return parseMetarHistory(rows);
}

export const TAF_STATIONS = METAR_STATIONS;

/**
 * aviationweather.gov raw TAF text → per-station raw reports. The raw
 * response carries one block per station, blocks separated by blank
 * lines, each starting with "TAF" (or the station id) and continued on
 * indented lines. Tolerant by design: a block whose station cannot be
 * identified is skipped, never guessed.
 */
export function parseTafReports(text, stations = TAF_STATIONS) {
  const byStation = {};
  for (const block of String(text || '').split(/\n\s*\n/)) {
    const station = stations.find((id) =>
      block.trimStart().slice(0, 16).includes(id),
    );
    if (!station) continue;
    byStation[station] = block.trim();
  }
  return byStation;
}

export async function fetchTafReports({
  fetchTextImpl = fetchText,
  stations = TAF_STATIONS,
} = {}) {
  const text = await fetchTextImpl(
    `https://aviationweather.gov/api/data/taf?ids=${stations.join(',')}&format=raw`,
  );
  return parseTafReports(text, stations);
}

export async function fetchCman4Series({
  fetchTextImpl = fetchText,
  lookbackHours = 14,
  now = Date.now(),
} = {}) {
  const text = await fetchTextImpl(
    'https://www.ndbc.noaa.gov/data/5day2/CMAN4_5day.txt',
  );
  return parseNdbcSeries(text, { sinceMs: now - lookbackHours * 3600e3 });
}

export async function fetchMesonetSeries({
  fetchJsonImpl = fetchJson,
  lookbackHours = 14,
} = {}) {
  const index = await fetchJsonImpl(
    'https://www.njweather.org/export/maps/maplayers.json',
  );
  const paths = index?.maplayers?.geojson || [];
  // Snapshots are 5 minutes apart, newest first: sample ~hourly.
  const picks = [];
  for (
    let i = 0;
    i < paths.length && picks.length <= Math.ceil(lookbackHours);
    i += 12
  )
    picks.push(paths[i]);
  if (!picks.length && paths[0]) picks.push(paths[0]);
  const snapshots = await Promise.all(
    picks.map((p) =>
      fetchJsonImpl(`https://www.njweather.org/export/maps/geojson/${p}`).catch(
        () => null,
      ),
    ),
  );
  return parseMesonetSeries(snapshots.filter(Boolean));
}

// ------------------------------------------------- series summarisation ----
function circularDelta(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function downsample(points, max = 16) {
  if (points.length <= max) return points;
  const step = Math.ceil(points.length / max);
  const out = points.filter((_, i) => i % step === 0);
  if (out[out.length - 1] !== points[points.length - 1])
    out.push(points[points.length - 1]);
  return out;
}

/**
 * One station's series, compacted for the prompt: downsampled points plus
 * the derived facts the named jobs turn on (pressure trend, biggest
 * wind shift, temperature range, whether precipitation was reported).
 * `fields` names which reading keys the points carry, so a station
 * without dewpoint (CMAN4) is never summarised as if it had one.
 */
export function summarizeStationSeries(stationId, points, { fields } = {}) {
  const pts = (points || []).filter((p) => p && p.at);
  if (!pts.length) return null;
  const pressures = pts
    .map((p) => p.pressureHpa)
    .filter((v) => v !== null && v !== undefined);
  let windShift = null;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (a.windDirDeg == null || b.windDirDeg == null) continue;
    const change = circularDelta(a.windDirDeg, b.windDirDeg);
    if (!windShift || change > windShift.changeDeg)
      windShift = {
        changeDeg: change,
        fromDeg: a.windDirDeg,
        toDeg: b.windDirDeg,
        betweenAt: [a.at, b.at],
      };
  }
  const temps = pts
    .map((p) => (p.tempF !== undefined ? p.tempF : p.airTempF))
    .filter((v) => v !== null && v !== undefined);
  return {
    points: downsample(pts),
    fields: fields || Object.keys(pts[0]).filter((k) => k !== 'at'),
    pressureTrendHpa:
      pressures.length > 1
        ? Math.round((pressures[pressures.length - 1] - pressures[0]) * 10) / 10
        : null,
    windShift,
    tempRangeF: temps.length ? [Math.min(...temps), Math.max(...temps)] : null,
    precipitationReported: pts.some((p) =>
      /RA|SN|DZ|TS|SH|FZ|PL|GR|GS/i.test(String(p.presentWeather || '')),
    ),
  };
}

// ------------------------------------------------------ summary assembly ----
const SEVERITY_RANK = { critical: 0, high: 1, moderate: 2, low: 3, info: 4 };
const slug = (s) =>
  String(s || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'item';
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
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

// ------------------------------------------------- news event times ----
// A news item's publication time is when the story was posted, not when
// the event happened. When the story's own text names the event's date
// ("December 16", "Dec. 16", "on Wednesday") — optionally with a clock
// time ("at 3:45 p.m.", "around 2 a.m.") — extract it DETERMINISTICALLY
// so the roundup can say when something happened, not just when it was
// published. No explicit date in the text → no eventAt: never guessed
// or inferred (William's event-time matching ask, Dec 16, 2026).

const NEWS_MONTHS = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};
const NEWS_WEEKDAYS = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};
const WEEKDAY_ALIASES = {
  ...NEWS_WEEKDAYS,
  sun: 0,
  mon: 1,
  tue: 2,
  tues: 2,
  wed: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  fri: 5,
  sat: 6,
};
const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const NEWS_MONTH_RE =
  /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
const NEWS_ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const NEWS_US_DATE_RE = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g;
const PUBLISH_DATELINE_PREFIX_RE =
  /\b(?:updated|published|posted)\s*(?:on\s+|:\s*)?$/i;
const NEWS_WEEKDAY_RE =
  /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i;
const NEWS_TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\b/i;

/** Clock time named in the text, as NY wall-clock parts; null if none. */
function newsTimeParts(text) {
  const m = NEWS_TIME_RE.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  if (hour < 1 || hour > 12) return null;
  hour %= 12;
  if (m[3].toLowerCase() === 'p') hour += 12;
  return { hour, minute: Number(m[2] || 0) };
}

function makeEventInfo(ms, hasTime) {
  const p = nyParts(ms);
  return {
    eventAt: new Date(ms).toISOString(),
    eventMs: ms,
    hasTime,
    // For date-only extractions (no clock time in text, anchored at local
    // midnight), the event could have occurred up to the end of that NY
    // calendar day; freshness gating uses this upper bound so an evening
    // incident from "Dec. 16" is not wrongly dropped at 8 AM Dec. 17.
    latestPossibleMs: hasTime
      ? ms
      : nyWallToUtcMs({
          year: p.year,
          month: p.month,
          day: p.day + 1,
          hour: 0,
          minute: 0,
        }),
  };
}

/**
 * Deterministic event-time extraction returning both the ISO timestamp
 * and precision metadata (hasTime, latestPossibleMs) used for roundup
 * freshness gating and local-date formatting.
 */
function extractNewsEventInfo(title, summary, pubMs) {
  if (!Number.isFinite(pubMs) || pubMs <= 0) return null;
  const text = `${title || ''} ${summary || ''}`;
  const timeMatch = newsTimeParts(text);
  const time = timeMatch || { hour: 0, minute: 0 };
  const hasTime = Boolean(timeMatch);
  const limit = pubMs + 24 * 3600e3;
  const pubYear = nyParts(pubMs).year;

  for (const monthMatch of text.matchAll(NEWS_MONTH_RE)) {
    const before = text.slice(
      Math.max(0, monthMatch.index - 24),
      monthMatch.index,
    );
    if (PUBLISH_DATELINE_PREFIX_RE.test(before)) continue;
    const month = NEWS_MONTHS[monthMatch[1].toLowerCase()];
    const day = Number(monthMatch[2]);
    if (month && day >= 1 && day <= 31) {
      let best = null;
      for (const year of [pubYear - 1, pubYear, pubYear + 1]) {
        const ms = nyWallToUtcMs({ year, month, day, ...time });
        const p = nyParts(ms);
        if (p.month === month && p.day === day && ms <= limit)
          if (best === null || ms > best) best = ms;
      }
      if (best !== null) return makeEventInfo(best, hasTime);
    }
  }

  for (const m of text.matchAll(NEWS_ISO_DATE_RE)) {
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    if (PUBLISH_DATELINE_PREFIX_RE.test(before)) continue;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const ms = nyWallToUtcMs({ year, month, day, ...time });
      const p = nyParts(ms);
      if (p.year === year && p.month === month && p.day === day && ms <= limit)
        return makeEventInfo(ms, hasTime);
    }
  }

  for (const m of text.matchAll(NEWS_US_DATE_RE)) {
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    if (PUBLISH_DATELINE_PREFIX_RE.test(before)) continue;
    const month = Number(m[1]);
    const day = Number(m[2]);
    const year = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const ms = nyWallToUtcMs({ year, month, day, ...time });
      const p = nyParts(ms);
      if (p.year === year && p.month === month && p.day === day && ms <= limit)
        return makeEventInfo(ms, hasTime);
    }
  }

  const weekdayMatch = NEWS_WEEKDAY_RE.exec(text);
  if (weekdayMatch) {
    const target = NEWS_WEEKDAYS[weekdayMatch[1].toLowerCase()];
    const pub = nyParts(pubMs);
    const pubWeekday = new Date(
      Date.UTC(pub.year, pub.month - 1, pub.day),
    ).getUTCDay();
    let back = (pubWeekday - target + 7) % 7;
    for (let tries = 0; tries < 2; tries += 1) {
      const d = new Date(Date.UTC(pub.year, pub.month - 1, pub.day - back));
      const ms = nyWallToUtcMs({
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        ...time,
      });
      if (ms <= limit) return makeEventInfo(ms, hasTime);
      back += 7;
    }
  }
  return null;
}

/**
 * The event time a news item's own text states, resolved in
 * America/New_York against its publication time: the most recent
 * matching date not after publication (+1 day tolerance for timezone
 * edges). Returns an ISO string, or null when the text names no date.
 * With no clock time in the text the date is anchored at local
 * midnight — only the date is meaningful then.
 */
export function extractNewsEventAt(title, summary, pubMs) {
  return extractNewsEventInfo(title, summary, pubMs)?.eventAt || null;
}

function isStaleEvent(latestPossibleMs, now) {
  return (
    Number.isFinite(latestPossibleMs) &&
    now - latestPossibleMs > ROUNDUP_FRESH_MAX_AGE_MS
  );
}

// ------------------------------------------------- weekday validation ----
const WEEKDAY_DATE_RE =
  /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thurs?|thu|fri|sat)(\.?,?)\s+(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/gi;
const DATE_PAREN_WEEKDAY_RE =
  /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\s*\(\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thurs?|thu|fri|sat)\.?\s*\)/gi;
const TODAY_WEEKDAY_RE =
  /\b(?:today(?:'s)?|tonight)\s*(?:,\s*|\(\s*|\bis\s+)(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi;

function nearestCalendarYear(month, day, referenceMs) {
  if (!Number.isFinite(referenceMs)) return null;
  const ref = nyParts(referenceMs);
  const refUtc = Date.UTC(ref.year, ref.month - 1, ref.day);
  let bestYear = null;
  let bestDiff = Infinity;
  for (const year of [ref.year - 1, ref.year, ref.year + 1]) {
    const candidate = new Date(Date.UTC(year, month - 1, day));
    if (
      candidate.getUTCFullYear() !== year ||
      candidate.getUTCMonth() + 1 !== month ||
      candidate.getUTCDate() !== day
    )
      continue;
    const diff = Math.abs(candidate.getTime() - refUtc);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestYear = year;
    }
  }
  return bestYear;
}

/**
 * Deterministic calendar check: find any explicit weekday+date pair
 * (e.g. "Wednesday, December 17" in 2026, when Dec 17 is Thursday) or
 * "today, <Weekday>" claim that disagrees with the real calendar in
 * America/New_York. Returns an array of mismatch objects (empty = clean).
 */
export function findWeekdayDateMismatches(text, referenceMs) {
  const s = String(text || '');
  const mismatches = [];
  const checkPair = (matchText, weekdayRaw, monthRaw, dayRaw, yearRaw) => {
    const claimed = WEEKDAY_ALIASES[weekdayRaw.toLowerCase()];
    const month = NEWS_MONTHS[monthRaw.toLowerCase()];
    const day = Number(dayRaw);
    if (claimed === undefined || !month || day < 1 || day > 31) return;
    const explicitYear = yearRaw ? Number(yearRaw) : null;
    const year = explicitYear ?? nearestCalendarYear(month, day, referenceMs);
    if (!Number.isFinite(year)) return;
    const d = new Date(Date.UTC(year, month - 1, day));
    if (
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() + 1 !== month ||
      d.getUTCDate() !== day
    ) {
      mismatches.push({
        match: matchText,
        claimed: WEEKDAY_NAMES[claimed],
        actual: 'invalid date',
        date: `${MONTH_NAMES[month - 1]} ${day}, ${year}`,
      });
      return;
    }
    const actual = d.getUTCDay();
    if (actual !== claimed) {
      mismatches.push({
        match: matchText,
        claimed: WEEKDAY_NAMES[claimed],
        actual: WEEKDAY_NAMES[actual],
        date: `${MONTH_NAMES[month - 1]} ${day}, ${year}`,
      });
    }
  };

  for (const m of s.matchAll(WEEKDAY_DATE_RE)) {
    // Guard against English modal verb "may" after an unpunctuated 3-letter word
    // (e.g. "sun may ..."); the month May is capitalized in prose.
    if (m[1].length <= 4 && !m[2] && m[3] === 'may') continue;
    checkPair(m[0], m[1], m[3], m[4], m[5]);
  }
  for (const m of s.matchAll(DATE_PAREN_WEEKDAY_RE)) {
    checkPair(m[0], m[4], m[1], m[2], m[3]);
  }
  if (Number.isFinite(referenceMs)) {
    const ref = nyParts(referenceMs);
    const actualToday = new Date(
      Date.UTC(ref.year, ref.month - 1, ref.day),
    ).getUTCDay();
    const todayDate = `${MONTH_NAMES[ref.month - 1]} ${ref.day}, ${ref.year}`;
    for (const m of s.matchAll(TODAY_WEEKDAY_RE)) {
      const claimed = NEWS_WEEKDAYS[m[1].toLowerCase()];
      if (claimed !== undefined && claimed !== actualToday) {
        mismatches.push({
          match: m[0],
          claimed: WEEKDAY_NAMES[claimed],
          actual: WEEKDAY_NAMES[actualToday],
          date: todayDate,
        });
      }
    }
  }
  return mismatches;
}

/**
 * Assemble the compact, evidence-labelled summary one pass reasons over.
 * Inputs are the already-public Local conditions object, the sidecar's
 * stored alerts (news_alerts rows, read over HTTP — never its DB), the
 * sidecar's local-news items, the station series, and the airports' TAF
 * forecasts. Every item gets a stable evidence id; the returned
 * `evidence` map is the ONLY set of ids a stored note may cite.
 * Raw streams never enter: counts, extremes and notable items only.
 */
export function assembleSummary({
  conditions,
  alerts = [],
  news = [],
  series = {},
  tafs = {},
  now = Date.now(),
  lookbackHours = PATTERN_LOOKBACK_HOURS_DEFAULT,
} = {}) {
  const sinceMs = now - lookbackHours * 3600e3;
  const evidence = new Map();
  const reg = (id, source, at, label, timeSource = null) => {
    if (!evidence.has(id))
      evidence.set(id, {
        id,
        source,
        at: at || null,
        label,
        ...(timeSource ? { timeSource } : {}),
      });
    return id;
  };
  const c = conditions || {};
  const health = [];
  const metaOf = (section, key) => {
    const m = c[key];
    if (m)
      health.push({
        section,
        source: m.source || null,
        status: m.status || null,
        updated: m.updated || null,
      });
  };

  // --- NWS alerts (active now; they frame the whole window).
  const nwsAlerts = (c.alerts?.active || []).map((a, i) => ({
    id: reg(
      `nws:${slug(a.event)}:${i}`,
      c.alerts?.source || 'National Weather Service',
      c.alerts?.updated,
      `${a.event} — ${a.area || 'area not stated'}`,
    ),
    event: a.event,
    severity: a.severity || null,
    area: a.area || null,
    expires: a.expires || null,
    headline: trunc(a.headline, 200),
  }));
  metaOf('nws-alerts', 'alerts');

  // --- Sidecar alerts (Fire Wire incidents, squawk/IPAWS watchers, …),
  // dated by event time (extracted date if earlier, else incident
  // first_seen; last_seen is only a fallback). Alerts whose event time
  // is older than ROUNDUP_FRESH_MAX_AGE_MS (24 h) are excluded from the
  // fresh roundup even when last_seen was bumped by a later sync or
  // follow-up match (Dec 17, 2026: a Dec 13 Fire Wire incident whose
  // last_seen kept refreshing stayed inside the 14 h window).
  // Local streams first: the county's own record (Fire Wire, the scanner
  // stream, the local ADS-B watchers) outranks the global ACARS watch,
  // whose worldwide emergency/medical traffic otherwise floods the top of
  // the list and buries the county's own incidents (Dec 16, 2026: 75 of
  // the 100 most recent alerts were ACARS; the county's two structure
  // fires never reached the model's attention).
  const LOCAL_STREAM = /firewire|adsb|squawk|scanner|ipaws|local/i;
  const streamTier = (a) => {
    const text = `${a.rule_id || ''} ${(a.sources || [])
      .map((src) =>
        typeof src === 'string' ? src : src?.name || src?.source || '',
      )
      .join(' ')}`;
    return LOCAL_STREAM.test(text) ? 0 : 1;
  };
  const incidentRows = (alerts || [])
    .filter((a) => (a.last_seen || 0) * 1000 >= sinceMs)
    .map((a) => {
      const firstSeenMs = a.first_seen ? a.first_seen * 1000 : null;
      const lastSeenMs = a.last_seen ? a.last_seen * 1000 : null;
      const extracted = extractNewsEventInfo(
        a.title,
        a.summary,
        firstSeenMs || lastSeenMs || now,
      );
      let eventMs;
      let latestPossibleMs;
      let hasTime;
      let timeSource;
      if (
        extracted &&
        (!Number.isFinite(firstSeenMs) ||
          extracted.latestPossibleMs < firstSeenMs)
      ) {
        eventMs = extracted.eventMs;
        latestPossibleMs = extracted.latestPossibleMs;
        hasTime = extracted.hasTime;
        timeSource = 'extracted-event-time';
      } else if (Number.isFinite(firstSeenMs) && firstSeenMs > 0) {
        eventMs = firstSeenMs;
        latestPossibleMs = firstSeenMs;
        hasTime = true;
        timeSource = 'incident-first-seen';
      } else {
        eventMs = lastSeenMs || 0;
        latestPossibleMs = eventMs;
        hasTime = true;
        timeSource = 'last-seen-fallback';
      }
      return { raw: a, eventMs, latestPossibleMs, hasTime, timeSource };
    })
    .filter((row) => !isStaleEvent(row.latestPossibleMs, now))
    .sort(
      (x, y) =>
        streamTier(x.raw) - streamTier(y.raw) ||
        (SEVERITY_RANK[String(x.raw.severity || '').toLowerCase()] ?? 5) -
          (SEVERITY_RANK[String(y.raw.severity || '').toLowerCase()] ?? 5) ||
        y.eventMs - x.eventMs ||
        (y.raw.last_seen || 0) - (x.raw.last_seen || 0),
    );
  const incidents = incidentRows.slice(0, 25).map((row) => {
    const a = row.raw;
    const sources = (a.sources || []).map((s) =>
      typeof s === 'string' ? s : s?.name || s?.source || 'unknown',
    );
    return {
      id: reg(
        `alert:${a.incident_key}`,
        sources[0] || 'sidecar alerts',
        iso(row.eventMs),
        trunc(a.title, 120),
        row.timeSource,
      ),
      rule: a.rule_id || null,
      severity: a.severity || null,
      title: trunc(a.title, 140),
      summary: trunc(a.summary, 200),
      eventAt: iso(row.eventMs),
      eventLocalDate: row.hasTime
        ? formatNyDateTime(row.eventMs)
        : formatNyDate(row.eventMs),
      timeSource: row.timeSource,
      firstSeen: iso((a.first_seen || 0) * 1000),
      lastSeen: iso((a.last_seen || 0) * 1000),
      sources,
    };
  });
  const squawkAlerts = incidents.filter((a) =>
    /adsb|squawk/i.test(`${a.rule || ''} ${(a.sources || []).join(' ')}`),
  );

  // --- Local news (Cape May Scanner + the other ingested local feeds,
  // read from the sidecar's /api/news/latest). Dated and ranked by
  // extracted event time when the text states one; publish/ingest time
  // is a labeled fallback. Items whose extracted event time is older
  // than ROUNDUP_FRESH_MAX_AGE_MS (24 h) are excluded from the fresh
  // roundup so a resurfaced story about an earlier fire cannot lead
  // as "overnight" news.
  const newsRows = (news || [])
    .map((n) => {
      const pubMs = Number(n.pub_ms) || 0;
      const extracted = extractNewsEventInfo(n.title, n.summary, pubMs);
      const effectiveMs = extracted ? extracted.eventMs : pubMs;
      const latestPossibleMs = extracted ? extracted.latestPossibleMs : pubMs;
      const timeSource = extracted ? 'event-time' : 'published-time-fallback';
      return {
        raw: n,
        pubMs,
        extracted,
        effectiveMs,
        latestPossibleMs,
        timeSource,
      };
    })
    .filter(
      (row) => row.pubMs >= sinceMs && !isStaleEvent(row.latestPossibleMs, now),
    )
    .sort((a, b) => b.effectiveMs - a.effectiveMs || b.pubMs - a.pubMs);
  const localNews = newsRows.slice(0, 12).map((row) => {
    const n = row.raw;
    return {
      id: reg(
        `news:${n.id}`,
        n.source_name || n.publisher || 'local news',
        iso(row.effectiveMs),
        trunc(n.title, 120),
        row.timeSource,
      ),
      source: n.source_name || n.publisher || null,
      publishedAt: iso(row.pubMs),
      publishedLocalDate: formatNyDateTime(row.pubMs),
      ...(row.extracted
        ? {
            eventAt: row.extracted.eventAt,
            eventLocalDate: row.extracted.hasTime
              ? formatNyDateTime(row.extracted.eventMs)
              : formatNyDate(row.extracted.eventMs),
          }
        : {}),
      timeSource: row.timeSource,
      title: trunc(n.title, 140),
      summary: trunc(n.summary, 200),
    };
  });
  health.push({
    section: 'local-news',
    source: 'Cape May Scanner + local feeds (sidecar /api/news/latest)',
    status: localNews.length
      ? 'ok'
      : (news || []).length
        ? 'no-data-in-window'
        : 'unavailable',
    updated: localNews[0]?.publishedAt || null,
  });

  // --- Scanner calls + traffic (from conditions). publicSafetyCalls pulls
  // up to 48 h of Fire Wire/CAD history, so filter out calls older than
  // ROUNDUP_FRESH_MAX_AGE_MS before putting them in the roundup.
  const scannerCalls = (c.publicSafetyCalls?.items || [])
    .map((f) => {
      const obsMs = f.observedAt ? Date.parse(f.observedAt) : NaN;
      return { raw: f, obsMs };
    })
    .filter(
      (row) => !Number.isFinite(row.obsMs) || !isStaleEvent(row.obsMs, now),
    )
    .sort((a, b) => (b.obsMs || 0) - (a.obsMs || 0))
    .slice(0, 12)
    .map((row, i) => {
      const f = row.raw;
      const timeSource = Number.isFinite(row.obsMs)
        ? 'incident-time'
        : 'unknown';
      return {
        id: reg(
          `call:${i}:${slug(f.type)}`,
          c.publicSafetyCalls?.source || 'Fire Wire scanner',
          f.observedAt,
          `${f.type}${f.location ? ` — ${f.location}` : ''}`,
          timeSource,
        ),
        type: f.type,
        location: f.location || null,
        at: f.observedAt || null,
        ...(Number.isFinite(row.obsMs)
          ? { eventLocalDate: formatNyDateTime(row.obsMs) }
          : {}),
        timeSource,
        summary: trunc(f.summary, 160),
      };
    });
  metaOf('public-safety-calls', 'publicSafetyCalls');
  const traffic = (c.trafficIncidents?.items || []).slice(0, 8).map((f, i) => ({
    id: reg(
      `traffic:${i}:${slug(f.type)}`,
      c.trafficIncidents?.source || 'traffic',
      null,
      f.type,
    ),
    type: f.type,
    road: f.road || f.from || null,
    description: trunc(f.description, 120),
  }));
  metaOf('traffic-incidents', 'trafficIncidents');

  // --- Flood / gauges / tides.
  const flood = {
    gaugesReporting: c.floodGauges?.reporting ?? null,
    atOrAboveFloodStage: (c.floodGauges?.atOrAboveFloodStage || []).map(
      (g) => ({
        gauge: g.gauge,
        category: g.category,
        observedNow: Boolean(g.observedNow),
        forecastTime: g.forecastTime || null,
      }),
    ),
    tideStations: (c.floodGauges?.tideStations || []).map((t) => ({
      station: t.station,
      observedFtMLLW: t.observedFtMLLW ?? null,
      observedAt: t.observedAt || null,
    })),
    predictedFloodingAnchors: (c.predictedFlooding?.anchors || []).map((a) => ({
      gauge: a.gauge,
      levelFt: a.levelFt,
    })),
  };
  metaOf('tide-gauges', 'floodGauges');

  // --- Outages.
  const outages = {
    byCounty: (c.powerOutages?.byCounty || []).map((k) => ({
      county: k.county,
      out: k.out,
      served: k.served,
    })),
    topTowns: (c.powerOutages?.topTowns || []).map((t) => ({
      town: t.town,
      out: t.out,
    })),
  };
  metaOf('power-outages', 'powerOutages');

  // --- Storm reports + mPING (observed weather on the ground).
  const stormReports = (c.stormReports?.items || [])
    .slice(0, 10)
    .map((r, i) => ({
      id: reg(
        `lsr:${i}:${slug(r.type)}`,
        c.stormReports?.source || 'IEM Local Storm Reports',
        r.observedAt,
        `${r.type} at ${r.place || 'South Jersey'}`,
      ),
      type: r.type,
      place: r.place || null,
      magnitude: r.magnitude || null,
      at: r.observedAt || null,
      narrative: trunc(r.narrative, 140),
    }));
  metaOf('storm-reports', 'stormReports');
  const mping = (c.mping?.items || []).slice(0, 6).map((r) => ({
    type: r.type,
    description: trunc(r.description, 100),
    at: r.observedAt || null,
  }));
  if (c.mping) metaOf('mping', 'mping');

  // --- Marine context (bay water temperature feeds the bubble job).
  const marine = (c.marine?.stations || [])
    .filter((s) => s.status === 'observed')
    .map((s) => ({
      station: s.station,
      waveHeightFt: s.waveHeightFt ?? null,
      waterTempF: s.waterTempF ?? null,
      windKt: s.windKt ?? null,
      at: s.observedAt || null,
    }));
  metaOf('marine-buoys', 'marine');

  // --- Air quality, when a provider has landed (OpenAQ et al.). Until
  // then the section is honestly absent and the health list says so.
  let airQuality = null;
  if (c.airQuality) {
    airQuality = {
      source: c.airQuality.source || null,
      status: c.airQuality.status || null,
      items: (c.airQuality.items || []).slice(0, 8),
    };
    metaOf('air-quality', 'airQuality');
  } else {
    health.push({
      section: 'air-quality',
      source: null,
      status: 'not-yet-available',
      updated: null,
    });
  }

  // --- The station line, inland → coast, each with its evidence id.
  const seriesById = {
    KMIV: series.metar?.KMIV,
    KACY: series.metar?.KACY,
    KWWD: series.metar?.KWWD,
    CMAN4: series.cman4,
    'mesonet:296': series.mesonet?.['296'],
    'mesonet:148': series.mesonet?.['148'],
    'mesonet:261': series.mesonet?.['261'],
  };
  const stationLine = [];
  for (const st of STATION_LINE) {
    const summary = summarizeStationSeries(st.id, seriesById[st.id]);
    if (!summary) {
      health.push({
        section: `station:${st.id}`,
        source: null,
        status: 'no-data-in-window',
        updated: null,
      });
      continue;
    }
    reg(
      `wx:${st.id}`,
      st.label,
      summary.points[summary.points.length - 1]?.at,
      `${st.label} weather series`,
    );
    stationLine.push({
      id: `wx:${st.id}`,
      station: st.label,
      side: st.side,
      ...summary,
    });
  }
  health.push({
    section: 'station-series',
    source: 'NOAA Aviation Weather Center (METAR) · NDBC · Rutgers NJWxNet',
    status: stationLine.length ? 'live' : 'unavailable',
    updated: iso(now),
  });
  metaOf('airport-weather', 'airports');
  metaOf('mesonet', 'mesonet');

  // --- Airport TAFs: the official days-ahead substance for the three
  // county-area airports, kept raw (the model reads TAF fluently) and
  // citable per station.
  const airportForecasts = [];
  for (const station of TAF_STATIONS) {
    const raw = tafs?.[station];
    if (!raw) continue;
    airportForecasts.push({
      id: reg(
        `taf:${station}`,
        `NWS TAF ${station}`,
        null,
        `TAF forecast for ${station}`,
      ),
      station,
      raw: trunc(raw, 600),
    });
  }
  health.push({
    section: 'airport-forecasts',
    source: 'NOAA Aviation Weather Center (TAF)',
    status: airportForecasts.length ? 'ok' : 'unavailable',
    updated: airportForecasts.length ? iso(now) : null,
  });

  const summary = {
    window: {
      from: iso(sinceMs),
      to: iso(now),
      lookbackHours,
      timeZone: PATTERN_TIME_ZONE,
      editionDate: formatNyDate(now),
      editionLocal: formatNyDateTime(now),
      fromLocal: formatNyDateTime(sinceMs),
    },
    counts: {
      nwsAlerts: nwsAlerts.length,
      incidents: incidents.length,
      localNews: localNews.length,
      scannerCalls: scannerCalls.length,
      trafficIncidents: traffic.length,
      stormReports: stormReports.length,
      stationsReporting: stationLine.length,
    },
    nwsAlerts,
    incidents,
    localNews,
    squawkAlerts: squawkAlerts.map((a) => a.id),
    scannerCalls,
    trafficIncidents: traffic,
    flood,
    outages,
    stormReports,
    mping,
    marine,
    airQuality,
    stationLine,
    airportForecasts,
    sourceHealth: health,
  };
  return { summary, evidence };
}

/**
 * Shrink a summary until its JSON fits the input-token cap. Reductions
 * are staged and recorded on summary.truncated — the model is told the
 * picture was trimmed, and how.
 */
export function fitSummary(summary, maxTokens = PATTERN_MAX_INPUT_TOKENS) {
  const applied = [];
  const size = () => estimateTokens(JSON.stringify(summary));
  const reductions = [
    () => {
      for (const st of summary.stationLine || [])
        st.points = downsample(st.points, 8);
      applied.push('station series thinned to 8 points');
    },
    () => {
      summary.incidents = (summary.incidents || []).slice(0, 10).map((a) => ({
        ...a,
        title: trunc(a.title, 100),
        summary: trunc(a.summary, 120),
      }));
      summary.scannerCalls = (summary.scannerCalls || []).slice(0, 6);
      summary.stormReports = (summary.stormReports || []).slice(0, 5);
      summary.localNews = (summary.localNews || []).slice(0, 6).map((n) => ({
        ...n,
        title: trunc(n.title, 100),
        summary: trunc(n.summary, 120),
      }));
      applied.push('incident/call/report lists shortened and clipped');
    },
    () => {
      for (const st of summary.stationLine || [])
        st.points = downsample(st.points, 4);
      applied.push('station series thinned to 4 points');
    },
    () => {
      summary.marine = [];
      summary.mping = [];
      summary.trafficIncidents = [];
      summary.scannerCalls = [];
      summary.stormReports = [];
      summary.localNews = [];
      summary.airportForecasts = [];
      applied.push(
        'marine, mPING, traffic, call, report, news and forecast sections dropped',
      );
    },
  ];
  let i = 0;
  while (size() > maxTokens && i < reductions.length) {
    reductions[i]();
    i += 1;
  }
  if (applied.length) summary.truncated = applied;
  return { text: JSON.stringify(summary), tokens: size(), truncated: applied };
}

// ------------------------------------------------------------ the prompt ----
export const PATTERN_SYSTEM_PROMPT = [
  'You are the pattern-reasoning pass for Cape May Dispatch, a county situational-awareness service for Cape May County, New Jersey.',
  'You receive ONE compact JSON summary of public data feeds for a time window. Reason over the WHOLE picture and report only patterns that connect facts across the summary — never restate a single feed item as a "pattern".',
  'Rules, all mandatory:',
  '1. Every claim in a note must cite evidence ids from the summary, in the note\'s "evidence" list. Cite ONLY ids that appear in the summary. Never invent a reading, a place, a time or a number that is not in the summary. (The COUNTY ROUNDUP job below is the one exception to the cross-feed rule: listing the window\'s significant recorded events, each cited, IS its job.)',
  '2. If nothing in the window connects into a pattern worth flagging, return an empty notes list. "No pattern" is a normal, expected result — most passes should return few notes or none. Exception: a window with significant local incidents or notable air activity always earns its COUNTY ROUNDUP note.',
  '3. Prefer few strong notes over many weak ones. At most 5 notes.',
  '4. Every note is a HYPOTHESIS, not a confirmed fact. Write descriptions in that register ("suggests", "is consistent with", "worth watching") and never present a note as official guidance or as a confirmed incident.',
  '5. Three named jobs, always checked:',
  '   - FRONT PASSAGE (job "front-passage"): look at the stationLine in order (inland to coast). A front passage shows as a wind-direction shift plus a pressure trough (fall then rise, or a sharp trend change) plus a temperature/dewpoint change arriving at the western/northern stations (KMIV, KACY, Woodbine) BEFORE the coastal ones (Cape May Court House, West Cape May, KWWD, CMAN4). State the observed timing per station and cite at least two station ids.',
  '   - THE CAPE MAY BUBBLE (job "cape-may-bubble"): during precipitation or storm conditions, check whether the coastal stations diverge from the inland ones — inland reporting precipitation or storms while the coastal stations stay dry, warmer, or show the weather weakening toward the bay (Delaware Bay and the Atlantic moderate the Cape). A bubble note MUST cite at least one inland station id AND at least one coastal station id. (Illustrative example from 2026-12-13, NOT today\'s data: inland stations reported morning snow while Cape May Court House stayed 51 °F and dry.)',
  '   - COUNTY ROUNDUP (job "county-roundup"): The Daily Dispatch\'s record of the window — the night that just passed, or the day so far. If the incident list contains significant LOCAL events (structure fires, motor-vehicle crashes, brush fires, rescues, road closures — the Fire Wire group, the scanner stream) or notable air activity from the ADS-B watchers (Special Air Mission, VIP, military, Coast Guard or medevac movements; emergency squawks), return ONE roundup note: title it for the window (for example "Overnight in the county"), describe the significant events in time order with their places, and cite each event\'s evidence id. Global ACARS traffic (airliner engine, medical and smoke reports from around the world) is NOT county news: mention it only when it involves this county\'s airspace or airports. If the window holds no significant local events and no notable air activity, return no roundup note. The localNews headlines are roundup material too: use them to corroborate and add context to incidents (for example, a news story about the same fire) and to note county items worth flagging (county government, Code Blue declarations, road or bridge work), citing each by its news: id. Always use the America/New_York date and weekday supplied in window (editionDate, editionLocal, fromLocal) and each item\'s eventLocalDate or publishedLocalDate — never compute or assert a weekday or date that disagrees with window.editionDate or the item\'s date fields. Respect timeSource: when an item carries eventAt / eventLocalDate (timeSource "event-time", "incident-first-seen", "extracted-event-time", or "incident-time"), state the event\'s real date and time; when an item only has timeSource "published-time-fallback" or "last-seen-fallback" (no eventAt), that timestamp is ONLY when the story was published or ingested, NOT when the event occurred — never frame a publish-only story as "overnight" or "today\'s" incident unless corroborated by a fresh incident or scanner call with an event time. Ground any outlook or watch claim about the days ahead in the NWS alerts and the airport TAFs (the taf: ids in airportForecasts) when they are present, and cite them.',
  '   Notes for other cross-feed patterns use job "general".',
  '6. Respect the sourceHealth section: do not build a note on a section whose status is unavailable or no-data-in-window, and say so in the watch field if a gap limits the conclusion.',
  'Reply as JSON only, exactly: {"notes": [{"title": "...", "description": "...", "confidence": 0.0 to 1.0, "job": "front-passage" | "cape-may-bubble" | "county-roundup" | "general", "watch": "what to watch next, or empty", "evidence": ["<id>", ...]}]}',
].join('\n');

export function buildPatternPrompt(summaryText) {
  return {
    system: PATTERN_SYSTEM_PROMPT,
    user: `Window summary (JSON). Evidence ids are the "id" fields and the stationLine ids.\n\n${summaryText}`,
  };
}

// ------------------------------------------------------- note validation ----
const CONFIDENCE_LABELS = { low: 0.3, moderate: 0.55, medium: 0.55, high: 0.8 };

export function confidenceLabel(confidence) {
  if (confidence >= 0.7) return 'high';
  if (confidence >= 0.45) return 'moderate';
  return 'low';
}

const OVERNIGHT_CLAIM_RE = /\b(overnight|last night|early this morning)\b/i;

function latestEvidenceMs(evidence) {
  let max = null;
  if (!evidence) return null;
  for (const entry of evidence.values()) {
    const ms = entry?.at ? Date.parse(entry.at) : NaN;
    if (Number.isFinite(ms) && (max === null || ms > max)) max = ms;
  }
  return max;
}

const EVIDENCE_ID_TOKEN_RE =
  /^(?:alert|call|wx|nws|news|taf|traffic|lsr):[A-Za-z0-9][A-Za-z0-9._:/-]*$/i;
const CITATION_CONNECTOR_RE = /^(?:and|&|\u2026|\.\.\.)$/i;

function isCitationGroup(inner, exactIds, bareIds) {
  const body = String(inner || '')
    .trim()
    .replace(/^(?:evidence|ids?|refs?|sources?)\s*:\s*/i, '')
    .trim();
  if (!body) return false;
  const parts = body.split(/[\s,;]+/).filter(Boolean);
  if (!parts.length) return false;
  let idCount = 0;
  for (const rawPart of parts) {
    const token = rawPart.replace(/^[`'"]+|[`'"]+$/g, '');
    if (!token) continue;
    if (
      exactIds.has(token) ||
      bareIds.has(token) ||
      EVIDENCE_ID_TOKEN_RE.test(token)
    ) {
      idCount += 1;
      continue;
    }
    if (CITATION_CONNECTOR_RE.test(token)) continue;
    return false;
  }
  return idCount > 0;
}

/**
 * Strip inline evidence-citation parentheticals — e.g.
 * "(alert:firewire-fw-...)" or "(call:0:medevac-flight-operation, ...)" —
 * from reader-facing note prose before capping and storage. Only groups
 * whose content consists exclusively of evidence-id tokens (known
 * prefixed patterns or ids from the note's own evidence set) are removed;
 * ordinary prose parentheticals such as "(KMIV)" or "(Wednesday)" stay
 * intact. Collapses leftover double spaces and dangling punctuation so
 * surrounding sentences read cleanly.
 */
export function stripInlineEvidenceCitations(text, evidenceIds = []) {
  const raw = String(text ?? '');
  if (!raw.includes('(')) return raw;
  const exactIds = new Set();
  const bareIds = new Set();
  for (const rawId of evidenceIds || []) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    exactIds.add(id);
    const colon = id.indexOf(':');
    if (colon > 0) {
      const prefix = id.slice(0, colon).toLowerCase();
      const bare = id.slice(colon + 1);
      if (
        bare &&
        prefix !== 'taf' &&
        (prefix !== 'wx' || bare.includes(':')) &&
        /[-_:]/.test(bare)
      ) {
        bareIds.add(bare);
      }
    }
  }
  let removed = false;
  const stripped = raw.replace(/\(([^()]*)\)/g, (match, inner) => {
    if (!isCitationGroup(inner, exactIds, bareIds)) return match;
    removed = true;
    return '';
  });
  if (!removed) return raw;
  return stripped
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,;:!?)\]])/g, '$1')
    .replace(/([(\[])[ \t]+/g, '$1')
    .replace(/[,;]+[ \t]*([.!?])/g, '$1')
    .replace(/,[ \t]*,+/g, ',')
    .replace(/;[ \t]*;+/g, ';')
    .replace(/,[ \t]*;/g, ';')
    .replace(/;[ \t]*,/g, ';')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
}

/**
 * Parse + validate the model's reply. A note survives only if every
 * evidence id it cites exists in the summary's evidence map (the same
 * citation discipline ai_situation.py applies to Q&A), its fields are
 * sane, any explicit weekday+date pair matches the real calendar, a
 * roundup does not frame publish-only items as overnight news without
 * event-timed evidence, and — for the bubble job — its evidence spans
 * BOTH the inland and the coastal side of the station line. Drops are
 * reported, never silent.
 */
export function parsePatternNotes(text, evidence, { now = null } = {}) {
  const dropped = [];
  const referenceMs = Number.isFinite(now) ? now : latestEvidenceMs(evidence);
  let parsed;
  try {
    parsed = JSON.parse(
      String(text || '')
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, ''),
    );
  } catch {
    return { notes: [], dropped: [{ reason: PARSE_FAILURE_DROP_REASON }] };
  }
  const rawNotes = Array.isArray(parsed?.notes) ? parsed.notes : [];
  const notes = [];
  for (const raw of rawNotes) {
    if (!raw || typeof raw !== 'object') {
      dropped.push({ reason: 'note was not an object' });
      continue;
    }
    const ids = [
      ...new Set((Array.isArray(raw.evidence) ? raw.evidence : []).map(String)),
    ];
    const title = trunc(
      stripInlineEvidenceCitations(raw.title, ids).trim(),
      140,
    ).trim();
    const description = trunc(
      stripInlineEvidenceCitations(raw.description, ids).trim(),
      PATTERN_NOTE_DESCRIPTION_MAX,
    ).trim();
    let confidence = Number(raw.confidence);
    if (!Number.isFinite(confidence) && typeof raw.confidence === 'string')
      confidence = CONFIDENCE_LABELS[raw.confidence.toLowerCase()] ?? NaN;
    const job = [
      'front-passage',
      'cape-may-bubble',
      'county-roundup',
      'general',
    ].includes(raw.job)
      ? raw.job
      : 'general';
    if (!title || !description) {
      dropped.push({ reason: 'note missing title or description' });
      continue;
    }
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      dropped.push({ reason: `note "${title}" had an unusable confidence` });
      continue;
    }
    if (!ids.length || ids.some((id) => !evidence.has(id))) {
      dropped.push({
        reason: `note "${title}" cited evidence not in the summary`,
      });
      continue;
    }
    if (job === 'cape-may-bubble') {
      const hasInland = ids.some((id) => INLAND_IDS.has(id));
      const hasCoast = ids.some((id) => COAST_IDS.has(id));
      if (!hasInland || !hasCoast) {
        dropped.push({
          reason: `bubble note "${title}" did not cite both inland and coastal stations`,
        });
        continue;
      }
    }
    if (
      job === 'front-passage' &&
      ids.filter((id) => id.startsWith('wx:')).length < 2
    ) {
      dropped.push({
        reason: `front note "${title}" cited fewer than two stations`,
      });
      continue;
    }
    const watch = trunc(
      stripInlineEvidenceCitations(raw.watch, ids).trim(),
      240,
    ).trim();
    const weekdayMismatches = findWeekdayDateMismatches(
      `${title} ${description} ${watch}`,
      referenceMs,
    );
    if (weekdayMismatches.length) {
      const m = weekdayMismatches[0];
      dropped.push({
        reason: `note "${title}" asserted "${m.match}" (${m.date} is ${m.actual}, not ${m.claimed})`,
      });
      continue;
    }
    if (
      job === 'county-roundup' &&
      OVERNIGHT_CLAIM_RE.test(`${title} ${description}`)
    ) {
      const nonForecast = ids
        .map((id) => evidence.get(id))
        .filter((e) => e && !e.id.startsWith('taf:'));
      if (
        nonForecast.length > 0 &&
        nonForecast.every(
          (e) =>
            e.timeSource === 'published-time-fallback' ||
            e.timeSource === 'last-seen-fallback',
        )
      ) {
        dropped.push({
          reason: `roundup note "${title}" framed publish/ingest-only items as overnight without event-timed evidence`,
        });
        continue;
      }
    }
    notes.push({
      title,
      description,
      confidence: Math.round(confidence * 100) / 100,
      confidenceLabel: confidenceLabel(confidence),
      job,
      watch,
      evidence: ids.map((id) => evidence.get(id)),
    });
    if (notes.length >= PATTERN_NOTES_PER_PASS_MAX) break;
  }
  return { notes, dropped };
}

// ------------------------------------------------------------------ store ----
export function patternStoreDir(env = process.env) {
  return (
    String(env.GEV_PATTERN_DIR || '').trim() ||
    path.join(process.cwd(), '.gev-data', 'pattern-reasoning')
  );
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Notes + metering on disk, repo-style (the community-reports pattern):
 * plain JSON files under .gev-data. Injectable directory for tests.
 * Metering is kept per UTC day to line up with the global LLM budget.
 */
export function createPatternStore(dir) {
  const notesFile = path.join(dir, 'notes.json');
  const meteringFile = path.join(dir, 'metering.json');
  const read = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const write = (file, value) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  };
  return {
    dir,
    listNotes(limit = 20) {
      const data = read(notesFile, { notes: [] });
      return (data.notes || []).slice(0, limit);
    },
    lastPassAt() {
      return read(notesFile, { lastPassAt: null }).lastPassAt || null;
    },
    lastPass() {
      return read(notesFile, { lastPass: null }).lastPass || null;
    },
    lastAttempt() {
      const a = read(notesFile, { lastAttempt: null }).lastAttempt;
      return a && typeof a === 'object' && typeof a.at === 'number' ? a : null;
    },
    /**
     * Record a scheduled pass attempt — ran or not — on the store.
     * addPass only ever writes for a pass that completed, so before
     * Dec 17, 2026 a scheduled pass that refused (a Gemini HTTP
     * error returns { ran: false } and the scheduler discarded it)
     * or never settled left no trace in any record: no note, no
     * metering, no log line. The attempt record is what the
     * broadcast composer reads to say an edition did not publish
     * and why.
     */
    recordAttempt({
      at,
      ran,
      reason = null,
      error = null,
      notes = null,
      model = null,
    }) {
      const data = read(notesFile, {
        notes: [],
        lastPassAt: null,
        lastPass: null,
      });
      data.lastAttempt = {
        at,
        ran: Boolean(ran),
        reason: ran ? null : String(reason || 'unknown'),
        error: error ? trunc(String(error), 200) : null,
        notes: typeof notes === 'number' ? notes : null,
        // Which model the attempt used — with the self-repair
        // ladder, a slot's LAST attempt may be the fallback
        // model's, and the record must say so.
        model: model ? String(model) : null,
      };
      write(notesFile, data);
      return data.lastAttempt;
    },
    addPass({ at, model, usage, costUsd, notes, dropped }) {
      const data = read(notesFile, {
        notes: [],
        lastPassAt: null,
        lastPass: null,
      });
      const stamped = (notes || []).map((n, i) => ({
        id: `pn-${at}-${i}`,
        generatedAt: new Date(at).toISOString(),
        model,
        ...n,
      }));
      const cutoff = at - PATTERN_NOTES_RETENTION_DAYS * 24 * 3600e3;
      data.notes = [...stamped, ...(data.notes || [])]
        .filter((n) => Date.parse(n.generatedAt) >= cutoff)
        .slice(0, PATTERN_NOTES_MAX);
      data.lastPassAt = at;
      data.lastPass = {
        at,
        model,
        notes: stamped.length,
        inputTokens: usage?.inputTokens || 0,
        outputTokens: usage?.outputTokens || 0,
        costUsd: Math.round((costUsd || 0) * 10000) / 10000,
        // Why candidate notes were rejected, kept on the record: a
        // zero-note pass must be able to explain itself (Dec 16, 2026:
        // the 8 PM pass stored 0 notes and the drop reasons were
        // computed, then thrown away — the failure was undiagnosable).
        dropped: (Array.isArray(dropped) ? dropped : [])
          .slice(0, PATTERN_DROPPED_REASONS_MAX)
          .map((d) => ({
            reason: trunc(String(d?.reason ?? ''), 200) || 'unspecified',
          })),
      };
      write(notesFile, data);
      const metering = read(meteringFile, { days: {} });
      const day = utcDay(at);
      const entry = metering.days[day] || {
        passes: 0,
        inputTokens: 0,
        outputTokens: 0,
        usd: 0,
      };
      entry.passes += 1;
      entry.inputTokens += usage?.inputTokens || 0;
      entry.outputTokens += usage?.outputTokens || 0;
      entry.usd = Math.round((entry.usd + (costUsd || 0)) * 10000) / 10000;
      metering.days[day] = entry;
      // Keep roughly a month of metering.
      for (const key of Object.keys(metering.days))
        if (key < utcDay(at - 31 * 24 * 3600e3)) delete metering.days[key];
      write(meteringFile, metering);
      return stamped;
    },
    meteringFor(day) {
      const metering = read(meteringFile, { days: {} });
      return (
        metering.days[day] || {
          passes: 0,
          inputTokens: 0,
          outputTokens: 0,
          usd: 0,
        }
      );
    },
  };
}

// -------------------------------------------------------------- the pass ----
/**
 * One pattern pass. Never throws; every refusal is a structured
 * { ran: false, reason }. All network seams are injectable — tests drive
 * it with fixtures and a fake Gemini response, and NO live Gemini call
 * happens in tests or during development.
 */
export async function runPatternPass({
  env = process.env,
  now = Date.now(),
  store,
  getConditions,
  getAlerts,
  getNews,
  fetchJsonImpl = fetchJson,
  fetchTextImpl = fetchText,
  geminiFetch = (...args) => globalThis.fetch(...args),
} = {}) {
  const config = patternConfig(env);
  if (config.state !== 'ready') return { ran: false, reason: config.state };
  if (!store || !getConditions) return { ran: false, reason: 'deps-missing' };
  const meter = store.meteringFor(utcDay(now));
  if (meter.usd >= config.dailyUsdCap)
    return { ran: false, reason: 'feature-daily-cap', meter };
  const admission = admitLlmRequest(env, now);
  if (!admission.ok)
    return { ran: false, reason: admission.code || 'llm-budget' };
  try {
    const [conditions, alerts, news, metar, cman4, mesonet, tafs] =
      await Promise.all([
        getConditions(),
        getAlerts ? getAlerts().catch(() => []) : Promise.resolve([]),
        getNews ? getNews().catch(() => []) : Promise.resolve([]),
        fetchMetarHistory({
          fetchJsonImpl,
          hours: config.lookbackHours,
        }).catch(() => null),
        fetchCman4Series({
          fetchTextImpl,
          lookbackHours: config.lookbackHours,
          now,
        }).catch(() => null),
        fetchMesonetSeries({
          fetchJsonImpl,
          lookbackHours: config.lookbackHours,
        }).catch(() => null),
        fetchTafReports({ fetchTextImpl }).catch(() => null),
      ]);
    const { summary, evidence } = assembleSummary({
      conditions,
      alerts,
      news,
      series: { metar, cman4, mesonet },
      tafs: tafs || {},
      now,
      lookbackHours: config.lookbackHours,
    });
    const fitted = fitSummary(summary, config.maxInputTokens);
    const prompt = buildPatternPrompt(fitted.text);
    const response = await geminiFetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`,
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': config.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt.user }] }],
          systemInstruction: { parts: [{ text: prompt.system }] },
          generationConfig: {
            responseMimeType: 'application/json',
            maxOutputTokens: config.maxOutputTokens,
            thinkingConfig: { thinkingLevel: 'LOW' },
          },
        }),
        signal: AbortSignal.timeout(120_000),
      },
    );
    if (!response.ok)
      return { ran: false, reason: `gemini-http-${response.status}` };
    const data = await response.json();
    const text = (data?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join('');
    const usage = {
      inputTokens: data?.usageMetadata?.promptTokenCount || 0,
      outputTokens:
        (data?.usageMetadata?.candidatesTokenCount || 0) +
        (data?.usageMetadata?.thoughtsTokenCount || 0),
    };
    const costUsd = estimateCostUsd(usage, config.model);
    noteLlmUsage(usage.inputTokens + usage.outputTokens, env);
    const { notes, dropped } = parsePatternNotes(text, evidence, { now });
    const stored = store.addPass({
      at: now,
      model: config.model,
      usage,
      costUsd,
      notes,
      dropped,
    });
    console.info(
      `[PatternReasoning] pass ${new Date(now).toISOString()}: ` +
        `${stored.length} note(s), ${usage.inputTokens} in / ${usage.outputTokens} out tokens, ` +
        `est $${costUsd.toFixed(4)} (summary ~${fitted.tokens} tokens${fitted.truncated.length ? `, trimmed: ${fitted.truncated.join('; ')}` : ''})` +
        (dropped.length
          ? `; dropped ${dropped.length} note(s): ${dropped.map((d) => d.reason).join('; ')}`
          : ''),
    );
    return { ran: true, notes: stored, dropped, usage, costUsd };
  } catch (error) {
    console.warn('[PatternReasoning] pass failed:', error?.message);
    return {
      ran: false,
      reason: 'error',
      error: error?.message || String(error),
    };
  }
}

// ------------------------------------------------------- Slack flag ----
const slackSlotFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: PATTERN_TIME_ZONE,
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

/**
 * The self-repair ladder's last resort: one post to the Dispatch
 * Slack channel when a scheduled slot's every attempt was refused,
 * so a dead edition is heard about that evening instead of being
 * discovered the next morning. The server had NO Slack posting path
 * before this (the news wire is an external cron, not server code),
 * so this is deliberately the smallest version: a single
 * chat.postMessage call behind env config — inert (no token, no
 * call, no error) unless GEV_PATTERN_SLACK_BOT_TOKEN is set, with
 * the channel overridable via GEV_PATTERN_SLACK_CHANNEL. Never
 * throws; the return says whether the flag actually landed.
 */
export async function postSlackPassFailure({
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  slotMs,
  reason = 'unknown',
  attempts = 0,
  fallbackModel = null,
} = {}) {
  const token = String(env.GEV_PATTERN_SLACK_BOT_TOKEN || '').trim();
  if (!token) return { posted: false, reason: 'not-configured' };
  const channel =
    String(env.GEV_PATTERN_SLACK_CHANNEL || '').trim() ||
    PATTERN_SLACK_CHANNEL_DEFAULT;
  const outcome =
    reason === PATTERN_PARSE_FAILURE_REASON
      ? `returned unparseable output (${reason})`
      : `was refused by the AI service (${reason})`;
  const text =
    `Cape May Dispatch: the ${slackSlotFormat.format(new Date(slotMs))} ET pattern pass ` +
    `${outcome} after ${attempts} attempt${attempts === 1 ? '' : 's'}` +
    (fallbackModel
      ? `, including one on the fallback model ${fallbackModel}`
      : '') +
    '. No edition published for this slot — /dispatch shows the failure notice.';
  try {
    const response = await fetchImpl('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ channel, text }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok) return { posted: true, channel };
    return {
      posted: false,
      reason: data?.error || `slack-http-${response.status}`,
    };
  } catch (error) {
    return { posted: false, reason: error?.message || String(error) };
  }
}

// ------------------------------------------------- source + scheduling ----
function noteToFeature(note) {
  return {
    id: `pattern:${note.id}`,
    kind: 'pattern-note',
    geometry: null,
    title: note.title,
    description: note.description,
    job: note.job,
    confidence: note.confidence,
    confidenceLabel: note.confidenceLabel,
    watch: note.watch || '',
    evidence: note.evidence || [],
    model: note.model || null,
    generatedAt: note.generatedAt,
    status: 'hypothesis',
    label: note.title,
  };
}

const SCHED_STARTED = Symbol.for('gev.patternReasoningScheduler');

/**
 * The pattern-reasoning service: a createSource envelope over the note
 * store (the Local panel reads it like every other source) plus the
 * twice-daily scheduler. Deps (conditions/alerts assembly) are injected
 * by index.js at install time, which keeps this module free of the
 * import cycle with the conditions assembler.
 */
export function createPatternReasoning({
  env = process.env,
  storeDir,
  deps = {},
} = {}) {
  const store = createPatternStore(storeDir || patternStoreDir(env));
  const state = { deps: { ...deps } };

  const source = createSource({
    name: 'pattern-reasoning',
    source: {
      name: 'Cape May Dispatch AI pattern reasoning (Google Gemini)',
      url: 'https://capemaydispatch.com',
      license:
        'AI-generated hypotheses over the public feeds in DATA_SOURCES.md. Not confirmed facts; not official guidance.',
    },
    ttlMs: 5 * 60e3,
    staleAfterMs: 30 * 60e3,
    // No disk-cached envelope: the note store is the persistence, and a
    // cached envelope could outlive a config change (flag/key) across a
    // restart. load() only reads the store's two small JSON files.
    diskName: null,
    async load() {
      const config = patternConfig(env);
      const meter = store.meteringFor(utcDay(Date.now()));
      const notes = store.listNotes(20);
      const base = {
        features: notes.map(noteToFeature),
        summary: {
          state: config.state,
          enabled: config.enabled,
          configured: Boolean(config.apiKey),
          model: config.model,
          lastPassAt: store.lastPassAt()
            ? new Date(store.lastPassAt()).toISOString()
            : null,
          lastAttempt: store.lastAttempt(),
          nextPassAt: new Date(
            nextPassAt(Date.now(), config.times),
          ).toISOString(),
          passesToday: meter.passes,
          estUsdToday: meter.usd,
          dailyUsdCap: config.dailyUsdCap,
          notesStored: notes.length,
        },
      };
      if (config.state === 'disabled')
        return {
          ...base,
          status: 'unavailable',
          note: 'Pattern reasoning is off on this server (GEV_PATTERN_REASONING_ENABLED is not set, or the LLM kill switch is on). Stored notes, if any, are shown below.',
        };
      if (config.state === 'not-configured')
        return {
          ...base,
          status: 'unavailable',
          note: 'Pattern reasoning is switched on but no Gemini API key is configured on the server.',
        };
      if (!store.lastPassAt())
        return {
          ...base,
          status: 'delayed',
          note: 'No pattern pass has run yet. Passes run at 08:00 and 20:00 Eastern.',
        };
      return base;
    },
  });

  async function runPass(now = Date.now(), { model } = {}) {
    return runPatternPass({
      // The fallback attempt runs the identical pass on the other
      // model: the model is env-chosen, so the override is an env
      // with GEMINI_PATTERN_MODEL swapped — nothing else differs.
      env: model ? { ...env, GEMINI_PATTERN_MODEL: model } : env,
      now,
      store,
      getConditions: state.deps.getConditions,
      getAlerts: state.deps.getAlerts,
      getNews: state.deps.getNews,
      fetchJsonImpl: state.deps.fetchJsonImpl,
      fetchTextImpl: state.deps.fetchTextImpl,
      geminiFetch: state.deps.geminiFetch,
    });
  }

  /**
   * One scheduled pass, with the two guards the Dec 17, 2026 miss
   * proved necessary:
   *  - a deadline: a pass that never settles (an evidence read that
   *    hangs) is cut off and reported as 'pass-timeout' instead of
   *    pending silently until the process dies;
   *  - an attempt record for EVERY outcome: runPatternPass reports
   *    refusals as { ran: false, reason } without writing anything,
   *    and the old tick discarded that result — a refused pass (the
   *    Dec 17 08:00 slot, most likely a Gemini HTTP error on a
   *    429-heavy morning) left no trace in any record or log.
   * Never rejects: the timer chain re-arms off its return.
   */
  async function runScheduledPass(
    now = Date.now(),
    { forSlot = null, model } = {},
  ) {
    const deadlineMs = patternConfig(env).passDeadlineMs;
    let timer = null;
    try {
      const result = await Promise.race([
        runPass(now, { model }),
        new Promise((resolve) => {
          timer = setTimeout(
            () => resolve({ ran: false, reason: 'pass-timeout' }),
            deadlineMs,
          );
          timer.unref?.();
        }),
      ]);
      const parseFailed = isParseFailure(result);
      const attemptRan = Boolean(result?.ran) && !parseFailed;
      const attemptReason = attemptRan
        ? null
        : parseFailed
          ? PATTERN_PARSE_FAILURE_REASON
          : result?.reason || 'unknown';
      const attempt = store.recordAttempt({
        at: forSlot ?? now,
        ran: attemptRan,
        reason: attemptReason,
        error: result?.error || null,
        notes: Array.isArray(result?.notes) ? result.notes.length : null,
        model: model || patternConfig(env).model,
      });
      if (!attemptRan)
        console.warn(
          `[PatternReasoning] scheduled pass ${parseFailed ? 'failed to parse' : 'did not run'}: ${attempt.reason}` +
            (attempt.error ? ` (${attempt.error})` : ''),
        );
      return parseFailed
        ? { ...result, reason: PATTERN_PARSE_FAILURE_REASON }
        : result;
    } catch (error) {
      // runPatternPass never throws by contract; this is the belt to
      // its braces — a scheduler-level failure is recorded too.
      try {
        store.recordAttempt({
          at: forSlot ?? now,
          ran: false,
          reason: 'error',
          error: error?.message || String(error),
          model: model || patternConfig(env).model,
        });
      } catch {
        // The store itself is unwritable; the log line is the record.
      }
      console.warn('[PatternReasoning] scheduled pass failed:', error?.message);
      return { ran: false, reason: 'error', error: error?.message };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const retrySleep = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      timer.unref?.();
    });

  /**
   * One scheduled slot, self-repairing (Dec 18, 2026; parse failures
   * added Dec 21, 2026). The first attempt runs on the primary model;
   * while the outcome is a retryable failure (Gemini 429/503 refusal
   * or a completed pass whose reply was not valid JSON) the ladder
   * retries the primary on the configured backoff, then makes ONE
   * attempt on the fallback model, and only when the ladder is
   * exhausted posts the Slack flag and returns the last outcome —
   * the /dispatch failure notice derived from the store stands. Any
   * other outcome (a completed pass with valid JSON, including 0
   * notes; the daily cap; the shared budget; a timeout; a config
   * refusal; a non-retryable HTTP error) ends the ladder immediately:
   * those are not failures a retry can cure, and the budget ones must
   * stop the slot, not spend around it.
   *
   * Every attempt goes through runScheduledPass, so every attempt
   * is recorded against the SLOT (forSlot) with the model it used,
   * while a pass that lands writes its own record at its actual
   * time — a retry that succeeds at +20 minutes composes an
   * edition labelled with that real pass time. No attempt starts
   * at or after the next slot: when the next slot arrives it runs
   * as itself, and a ladder cut off by that boundary does not
   * flag — the new slot's own outcome supersedes the old one.
   * Never rejects.
   */
  async function runSlotWithRetries(slotMs, { firstNow = Date.now() } = {}) {
    const config = patternConfig(env);
    const nextSlot = nextPassAt(slotMs, config.times);
    let attempts = 0;
    let result = await runScheduledPass(firstNow, { forSlot: slotMs });
    attempts += 1;
    if (!isRetryablePassFailure(result)) return result;
    for (const delay of config.retryDelaysMs) {
      if (Date.now() + delay >= nextSlot) return result;
      await retrySleep(delay);
      if (Date.now() >= nextSlot) return result;
      result = await runScheduledPass(Date.now(), { forSlot: slotMs });
      attempts += 1;
      if (!isRetryablePassFailure(result)) return result;
    }
    let fallbackTried = false;
    if (config.fallbackModel && config.fallbackModel !== config.model) {
      if (Date.now() >= nextSlot) return result;
      fallbackTried = true;
      result = await runScheduledPass(Date.now(), {
        forSlot: slotMs,
        model: config.fallbackModel,
      });
      attempts += 1;
      if (!isRetryablePassFailure(result)) return result;
    }
    const failureReason = isParseFailure(result)
      ? PATTERN_PARSE_FAILURE_REASON
      : result?.reason || 'unknown';
    const flag = await postSlackPassFailure({
      env,
      fetchImpl: state.deps.slackFetch,
      slotMs,
      reason: failureReason,
      attempts,
      fallbackModel: fallbackTried ? config.fallbackModel : null,
    });
    const outcomeWord =
      failureReason === PATTERN_PARSE_FAILURE_REASON
        ? 'unparseable'
        : 'refused';
    if (flag.posted)
      console.warn(
        `[PatternReasoning] slot ${new Date(slotMs).toISOString()} ${outcomeWord} on all ${attempts} attempt(s); flagged in Slack (${flag.channel}).`,
      );
    else
      console.warn(
        `[PatternReasoning] slot ${new Date(slotMs).toISOString()} ${outcomeWord} on all ${attempts} attempt(s); Slack flag not posted (${flag.reason}).`,
      );
    return result;
  }

  /** Arm the twice-daily timer (eventLog idiom: once per process,
   * unref'd timers, re-armed from the NY wall clock after each pass). */
  function install(installDeps = {}) {
    Object.assign(state.deps, installDeps);
    if (!patternConfig(env).enabled || globalThis[SCHED_STARTED]) return false;
    globalThis[SCHED_STARTED] = true;
    const arm = () => {
      const now = Date.now();
      const next = nextPassAt(now, patternConfig(env).times);
      const timer = setTimeout(tick, Math.max(1000, next - now));
      timer.unref?.();
    };
    const tick = async () => {
      try {
        const now = Date.now();
        // The slot this tick serves: the ladder keys every attempt
        // to it, so the record (and the Dispatch failure notice)
        // names the slot, not whichever retry happened to run last.
        const slot = lastScheduledSlotAt(now, patternConfig(env).times);
        await runSlotWithRetries(slot ?? now, { firstNow: now });
      } catch {
        // runSlotWithRetries records its own failures and never
        // rejects by contract; the chain re-arms regardless.
      }
      arm();
    };
    arm();
    // A slot that passed while this process was down (a deploy
    // restart spanning the slot, a crash, a stopped service) used
    // to vanish: the new process simply armed for the next slot and
    // nothing anywhere said a pass was owed. Run a recent miss now
    // as a catch-up; record an older one so the record — and the
    // Dispatch page — can say it was missed.
    const now = Date.now();
    const missed = missedSlotAction({
      now,
      times: patternConfig(env).times,
      lastPassAt: store.lastPassAt(),
      lastAttemptAt: store.lastAttempt()?.at ?? null,
    });
    if (missed.action === 'record') {
      store.recordAttempt({
        at: missed.slot,
        ran: false,
        reason: 'missed-while-down',
      });
      console.warn(
        `[PatternReasoning] pass slot ${new Date(missed.slot).toISOString()} was missed while the service was down; recorded, not reconstructed.`,
      );
    } else if (missed.action === 'catch-up') {
      console.warn(
        `[PatternReasoning] pass slot ${new Date(missed.slot).toISOString()} was missed while the service was down; running a catch-up pass.`,
      );
      // A catch-up is the slot's own pass, run late — it gets the
      // same self-repair ladder a tick-fired slot gets.
      void runSlotWithRetries(missed.slot, { firstNow: now });
    }
    return true;
  }

  return {
    source,
    runPass,
    install,
    store,
    runScheduledSlot: runSlotWithRetries,
  };
}
