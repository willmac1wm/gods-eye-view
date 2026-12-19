/**
 * Shared plumbing for the Cape May County / South Jersey local-awareness
 * sources (NWS alerts, gauges, buoys, airports, outages, facilities, ...).
 *
 * Every source returns the same envelope so the browser can always show
 * where data came from, when it was updated and how trustworthy it is:
 *
 *   {
 *     source: { name, url?, license? },
 *     fetchedAt,                // ms: when THIS server last fetched it
 *     status,                   // 'live' | 'delayed' | 'unavailable'
 *     note?,                    // why delayed/unavailable, in plain words
 *     features: [ { id, geometry, title, kind, status, observedAt, ... } ],
 *     summary?
 *   }
 *
 * `status` describes the feed. Each feature may carry its own `status`
 * ('observed', 'forecast', 'estimated', 'not-reporting', 'unverified', ...).
 * A refresh that fails keeps the last good envelope and marks it delayed —
 * stale data is never relabelled as live. An envelope with no features and no
 * failed refresh is never marked delayed for age alone: it keeps its own note.
 */
import fs from 'node:fs';
import path from 'node:path';

export const SOUTH_JERSEY_BBOX = Object.freeze({
  west: -75.45,
  south: 38.85,
  east: -74.3,
  north: 39.75,
});

export const UA =
  'GodsEyeView/0.3 (Cape May County local situational awareness; contact via capemaydispatch.com)';

const CACHE_DIR = path.join(process.cwd(), '.gev-cache', 'local');

export async function fetchJson(
  url,
  { headers = {}, timeoutMs = 20000, method = 'GET', body } = {},
) {
  const response = await fetch(url, {
    method,
    body,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok)
    throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.json();
}

export async function fetchText(url, { headers = {}, timeoutMs = 20000 } = {}) {
  const response = await fetch(url, {
    headers: { 'User-Agent': UA, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok)
    throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.text();
}

export function readDiskCache(name) {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(CACHE_DIR, `${name}.json`), 'utf8'),
    );
  } catch {
    return null;
  }
}

export function writeDiskCache(name, value) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(CACHE_DIR, `${name}.json`),
      JSON.stringify(value),
    );
  } catch (error) {
    console.warn('[Local] disk cache write failed:', name, error?.message);
  }
}

export function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function inBox(lat, lon, box = SOUTH_JERSEY_BBOX) {
  return (
    lat >= box.south && lat <= box.north && lon >= box.west && lon <= box.east
  );
}

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
const OVERPASS_COOLDOWN_MS = 10 * 60e3;
const overpassCooldownUntil = new Map();

export async function overpass(query, timeoutMs = 15000) {
  let last;
  const now = Date.now();
  const ordered = [
    ...OVERPASS.filter((ep) => (overpassCooldownUntil.get(ep) || 0) <= now),
    ...OVERPASS.filter((ep) => (overpassCooldownUntil.get(ep) || 0) > now),
  ];
  for (const endpoint of ordered) {
    try {
      const res = await fetchJson(endpoint, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeoutMs,
      });
      overpassCooldownUntil.delete(endpoint);
      return res;
    } catch (error) {
      overpassCooldownUntil.set(endpoint, Date.now() + OVERPASS_COOLDOWN_MS);
      last = error;
    }
  }
  throw last || new Error('Overpass unavailable');
}

/**
 * One cached source. `load()` returns { features, summary?, note?, status? }.
 * `ttlMs` is how long a result is fresh; `staleAfterMs` is when a kept result
 * must be labelled delayed. `diskName` persists envelopes to `.gev-cache/local`
 * (enabled by default as `name`) so a restart never starts cold.
 *
 * Polite API backoff: when `load()` fails, consecutive retries back off
 * exponentially (or 15 min immediately on HTTP 429 / 401 / 403) so a rate-
 * limited or struggling upstream API is never hammered on every poll.
 */
export function createSource({
  name,
  source,
  ttlMs,
  staleAfterMs = ttlMs * 3,
  minRetryMs = Math.min(30_000, Math.max(5_000, Math.floor(ttlMs / 2))),
  maxRetryMs = 15 * 60_000,
  load,
  diskName = name,
}) {
  let envelope = null;
  let checkedAt = 0;
  let lastError = null;
  let inflight = null;
  let failures = 0;
  let retryAfterAt = 0;
  if (diskName) {
    const disk = readDiskCache(diskName);
    if (
      disk?.features &&
      disk.status !== 'unavailable' &&
      Number.isFinite(disk.fetchedAt)
    ) {
      envelope = disk;
      checkedAt = disk.fetchedAt;
    }
  }

  async function refresh() {
    try {
      const result = await load();
      const status = result.status || 'live';
      const unavailable = status === 'unavailable';
      const now = Date.now();
      envelope = {
        source: result.source || source,
        fetchedAt: unavailable ? null : now,
        status,
        note: result.note || null,
        features: result.features || [],
        summary: result.summary || null,
      };
      checkedAt = now;
      lastError = null;
      failures = 0;
      retryAfterAt = 0;
      if (diskName && !unavailable) writeDiskCache(diskName, envelope);
    } catch (error) {
      lastError = error?.message || String(error);
      failures += 1;
      const isQuotaOrAuth = /HTTP (401|403|429)\b/i.test(lastError);
      const backoff = isQuotaOrAuth
        ? maxRetryMs
        : Math.min(maxRetryMs, minRetryMs * 2 ** Math.min(6, failures - 1));
      retryAfterAt = Date.now() + backoff;
      console.warn(
        `[Local:${name}] ${lastError} (backing off ${Math.round(backoff / 1000)}s)`,
      );
    }
  }

  async function get() {
    const now = Date.now();
    const fresh =
      envelope &&
      (Number.isFinite(envelope.fetchedAt)
        ? now - envelope.fetchedAt < ttlMs
        : now - checkedAt < ttlMs);
    const coolingDown = now < retryAfterAt;
    if (!fresh && !coolingDown) {
      inflight ??= refresh().finally(() => {
        inflight = null;
      });
      // Wait only when there is nothing at all to serve.
      if (!envelope) await inflight;
    }
    if (!envelope) {
      return {
        source,
        fetchedAt: null,
        status: 'unavailable',
        note: lastError
          ? `Source unavailable: ${lastError}`
          : 'Source unavailable',
        features: [],
        summary: null,
      };
    }
    if (
      envelope.status === 'unavailable' ||
      !Number.isFinite(envelope.fetchedAt)
    ) {
      return envelope;
    }
    const age = Date.now() - envelope.fetchedAt;
    // A source with ZERO features and no failed refresh has no data to go
    // stale: envelopes here are request-driven (and disk-cached across
    // restarts), so their age only says when a client last asked. Serve the
    // envelope's own note ("No sensors reporting near the county — nearest
    // 179 km away") as the standing state instead of an age-only DELAYED.
    // A refresh that actually failed still reads delayed, empty or not.
    if (!lastError && !envelope.features?.length) return envelope;
    if (age > staleAfterMs || (lastError && age > ttlMs)) {
      return {
        ...envelope,
        status: 'delayed',
        note:
          `Last successful update ${Math.round(age / 60000)} min ago` +
          (lastError ? ` — latest refresh failed (${lastError})` : ''),
      };
    }
    return envelope;
  }

  return { name, get };
}
