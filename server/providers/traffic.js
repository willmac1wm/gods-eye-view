import path from 'node:path';
import { promises as fsp } from 'node:fs';

import {
  readResponseBytesCapped,
  readResponseJsonCapped,
} from './common/http.js';
import {
  isValidTileCoord as isValidTomTomTile,
  utcDayKey as tomtomUtcDayKey,
  normalizeBudget as normalizeTomTomBudget,
  isOverBudget as isTomTomOverBudget,
} from '../../src/data/tomtomTiles.js';
import { admitSameSite } from './common/same-site.js';

/**
 * TomTom traffic-flow vector-tile proxy with a daily budget governor.
 *
 * Upstream: https://api.tomtom.com/traffic/map/4/tile/flow/relative/{z}/{x}/{y}.pbf
 * (style `relative`; the response is an UNCOMPRESSED Mapbox Vector Tile, layer
 * "Traffic flow"). The key comes from TOMTOM_API_KEY server-side only — the
 * browser fetches same-origin `/api/tomtom/flow/{z}/{x}/{y}.pbf`.
 *
 * GET /api/tomtom/incidents serves the cape-tomtom layer from TomTom's
 * Incident Details v5 API (same key, same bbox the old Python site used):
 * the incidents list the native /api/tomtom flow tiles never carried.
 * 15-minute server cache + circuit breaker (401/403/429 back off, last-good
 * data served while open). Incident calls do NOT count against the tile
 * budget — they are a different quota pool.
 *
 * Cache: memory + disk (.gev-cache/tomtom/), TTL 120 s (traffic is fresh
 * data), single-flight per tile, serve-stale-on-failure — the celestrakProxy
 * pattern. Cache hits never count against the budget.
 *
 * Budget governor (mirrors the OpenSky credit-governor philosophy — last-good
 * data beats a dead layer): a persistent counter (.gev-cache/tomtom/budget.json,
 * keyed by UTC date, reset on day change) counts upstream fetch attempts
 * against a soft cap (TOMTOM_DAILY_TILE_BUDGET). Over the cap the proxy
 * serves stale tiles when available, else 429 {error:'budget'}.
 *
 * The default is derived from TomTom's published free allowance, which is
 * granted MONTHLY, not daily: 200,000 Traffic Flow & Incidents tile requests
 * per month (https://docs.tomtom.com/pricing/). The previous 40,000/day
 * default — and the "~50k/day" figure this comment used to cite — exhausted
 * a month's entire allowance in five days, leaving the traffic layer dead
 * for the rest of the billing period. 6,000/day keeps a full 31-day month
 * inside the allowance (186,000) with headroom to spare.
 *
 * Cross-site gate: both routes refuse cross-site browser requests with 403
 * (the gate Mapillary, OpenAI and Places already use). Every uncached tile is
 * a billed upstream attempt counted against the persistent daily budget, so
 * without the gate any web page the user visits could fire `<img>` requests
 * at distinct tiles, spend the TomTom quota and leave the traffic layer on
 * 429 budget for the rest of the UTC day.
 *
 * GET /api/tomtom/status → {hasKey, dailyCount, budget, date}. Keyless mode:
 * status reports hasKey:false and the tile endpoint 503s {error:'no_key'}
 * without touching upstream — the traffic layer then stays in simulation mode.
 * A present-but-rejected key (401/403) trips a one-hour tile auth circuit:
 * status gains authFailed/authStatus, tiles serve stale-or-503 {error:'auth'},
 * and no budget or upstream calls are spent until the circuit closes.
 *
 * @returns {import('vite').Plugin}
 */
// Cape May County plus its approach corridors (GSP/Route 9/Route 47/Route 55
// up past Atlantic City). ~5,700 km^2, under Incident Details' 10,000 km^2 cap.
export const TOMTOM_INCIDENT_BBOX = Object.freeze([
  -75.25, 38.85, -74.4, 39.55,
]);

export const TOMTOM_INCIDENT_FIELDS =
  '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,' +
  'magnitudeOfDelay,events{description,code},startTime,endTime,from,to,' +
  'length,delay,roadNumbers,lastReportTime}}}';

export const TOMTOM_ICON_CATEGORY = Object.freeze({
  0: 'Unknown',
  1: 'Accident',
  2: 'Fog',
  3: 'Dangerous conditions',
  4: 'Rain',
  5: 'Ice',
  6: 'Traffic jam',
  7: 'Lane closed',
  8: 'Road closed',
  9: 'Road works',
  10: 'Wind',
  11: 'Flooding',
  14: 'Broken-down vehicle',
});

// 4 is TomTom's "undefined": closures and other open-ended delays.
export const TOMTOM_MAGNITUDE = Object.freeze({
  0: 'Unknown',
  1: 'Minor',
  2: 'Moderate',
  3: 'Major',
  4: 'Indefinite',
});

const MAX_INCIDENT_LINE_POINTS = 60;

/** Thin a long incident line so a jam doesn't bloat the payload. */
export function thinIncidentLine(coords) {
  if (!Array.isArray(coords) || coords.length <= MAX_INCIDENT_LINE_POINTS)
    return coords || [];
  const step = Math.ceil(coords.length / MAX_INCIDENT_LINE_POINTS);
  const out = coords.filter((_, i) => i % step === 0);
  if ((coords.length - 1) % step !== 0) out.push(coords[coords.length - 1]);
  return out;
}

/** One TomTom Incident Details v5 feature -> the mapTomTom() incident shape. */
export function normalizeTomTomIncident(feature) {
  const geom = feature?.geometry || {};
  const props = feature?.properties || {};
  const coords = geom?.coordinates;
  if (!coords) return null;
  let line;
  if (geom.type === 'Point') line = [coords];
  else if (geom.type === 'LineString') line = coords;
  else return null;
  const [lng, lat] = line[Math.floor(line.length / 2)].slice(0, 2);
  const events = props.events || [];
  return {
    id: props.id,
    category: TOMTOM_ICON_CATEGORY[props.iconCategory] || 'Traffic incident',
    icon_category: props.iconCategory,
    magnitude: TOMTOM_MAGNITUDE[props.magnitudeOfDelay] || 'Unknown',
    magnitude_of_delay: props.magnitudeOfDelay,
    description:
      events
        .map((e) => e?.description)
        .filter(Boolean)
        .join('; ') || null,
    from: props.from,
    to: props.to,
    roads: props.roadNumbers || [],
    delay_s: props.delay,
    length_m: props.length,
    start_time: props.startTime,
    end_time: props.endTime,
    last_report: props.lastReportTime,
    lat,
    lng,
    // [lat, lng] pairs for the map; thinned so a long jam stays small.
    line: thinIncidentLine(line).map(([pLng, pLat]) => [pLat, pLng]),
  };
}

export function tomtomProxy() {
  const TILE_TTL_MS = 120_000;
  const CACHE_DIR = path.join(process.cwd(), '.gev-cache', 'tomtom');
  const BUDGET_PATH = path.join(CACHE_DIR, 'budget.json');
  // 200,000/month free tier / 31 days = 6,451. Rounded down for headroom.
  const DEFAULT_DAILY_BUDGET = 6000;
  const MEM_MAX_ENTRIES = 256;
  const UPSTREAM_TIMEOUT_MS = 15000;
  /** Flow tiles are well under 1 MB; this bounds a runaway body, not a budget. */
  const TOMTOM_TILE_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

  /** @type {Map<string, {at:number, buf:Buffer}>} tile key `z/x/y` -> cached tile (kept past TTL for serve-stale). */
  const mem = new Map();
  /** @type {Map<string, Promise<{at:number, buf:Buffer}|null>>} single-flight per tile. */
  const inflight = new Map();

  /** @type {{date:string, count:number}|null} lazily-loaded persistent counter. */
  let budget = null;
  let budgetLoaded = false;

  function dailyBudgetLimit() {
    const raw = Number.parseInt(process.env.TOMTOM_DAILY_TILE_BUDGET || '', 10);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DAILY_BUDGET;
  }

  async function loadBudgetOnce() {
    if (budgetLoaded) return;
    budgetLoaded = true;
    try {
      const parsed = JSON.parse(await fsp.readFile(BUDGET_PATH, 'utf8'));
      if (
        parsed &&
        typeof parsed.date === 'string' &&
        Number.isFinite(parsed.count)
      ) {
        budget = parsed;
      }
    } catch {
      /* no budget file yet */
    }
  }

  async function persistBudget() {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(BUDGET_PATH, JSON.stringify(budget), 'utf8');
    } catch (err) {
      console.warn('[tomtom-proxy] budget write failed:', err?.message || err);
    }
  }

  /** Roll the counter to today (UTC) and return it. */
  function currentBudget() {
    budget = normalizeTomTomBudget(budget, tomtomUtcDayKey());
    return budget;
  }

  /** Count one upstream fetch attempt against today's budget (async persist). */
  function recordUpstreamFetch() {
    currentBudget().count += 1;
    void persistBudget();
  }

  const tilePath = (key) =>
    path.join(CACHE_DIR, `flow-${key.replaceAll('/', '-')}.pbf`);

  /** Disk-cache read; tile age comes from the file's mtime. */
  async function readDiskTile(key) {
    try {
      const [stat, buf] = await Promise.all([
        fsp.stat(tilePath(key)),
        fsp.readFile(tilePath(key)),
      ]);
      return { at: stat.mtimeMs, buf };
    } catch {
      return null;
    }
  }

  async function writeDiskTile(key, buf) {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(tilePath(key), buf);
    } catch (err) {
      console.warn(
        `[tomtom-proxy] tile cache write failed for ${key}:`,
        err?.message || err,
      );
    }
  }

  /** LRU-ish memory insert (Map preserves insertion order; evict the oldest). */
  function memSet(key, entry) {
    if (!mem.has(key) && mem.size >= MEM_MAX_ENTRIES) {
      const oldest = mem.keys().next().value;
      mem.delete(oldest);
    }
    mem.set(key, entry);
  }

  async function fetchUpstream(z, x, y) {
    const url =
      'https://api.tomtom.com/traffic/map/4/tile/flow/relative/' +
      `${z}/${x}/${y}.pbf?key=${encodeURIComponent(process.env.TOMTOM_API_KEY)}`;
    recordUpstreamFetch(); // attempts count — upstream bills the request either way
    const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = await readResponseBytesCapped(
      res,
      TOMTOM_TILE_MAX_RESPONSE_BYTES,
      signal,
    );
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buf.length === 0) throw new Error('empty tile body');
    return buf;
  }

  // Tile-path auth circuit: a rejected key (401/403) will not heal between
  // tile requests, so after the first rejection the proxy stops spending
  // budget counter and upstream calls on it for an hour — stale tiles are
  // served when available and /status reports authFailed — instead of
  // burning the daily budget against a dead key all day (Dec 10: the
  // configured key had been revoked and every tile attempt counted).
  const TILE_AUTH_COOLDOWN_MS = 3_600_000;
  let tileAuthCircuitUntil = 0;
  let tileAuthStatus = 0;

  function tileAuthCircuitOpen() {
    return Date.now() < tileAuthCircuitUntil;
  }

  function tripTileAuthCircuit(status) {
    tileAuthStatus = status;
    tileAuthCircuitUntil = Date.now() + TILE_AUTH_COOLDOWN_MS;
    console.warn(
      `[tomtom-proxy] TomTom rejected the API key (HTTP ${status}) — flow tiles paused for ${Math.round(TILE_AUTH_COOLDOWN_MS / 60000)} min; check TOMTOM_API_KEY`,
    );
  }

  // --- Incident Details v5 (cape-tomtom layer) ---
  const INCIDENTS_TTL_MS = 900_000; // 15 minutes, like the old site
  const INCIDENTS_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
  let incidentsCache = null; // { at, incidents }
  let incidentsInflight = null;
  let circuitOpenUntil = 0;
  let circuitReason = '';

  function tripIncidentCircuit(reason, cooldownMs) {
    circuitOpenUntil = Date.now() + cooldownMs;
    circuitReason = reason;
  }

  function incidentCircuitOpen() {
    return Date.now() < circuitOpenUntil;
  }

  async function fetchTomTomIncidents() {
    const params = new URLSearchParams({
      key: process.env.TOMTOM_API_KEY,
      bbox: TOMTOM_INCIDENT_BBOX.join(','),
      fields: TOMTOM_INCIDENT_FIELDS,
      language: 'en-US',
      timeValidityFilter: 'present',
    });
    const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    const res = await fetch(
      `https://api.tomtom.com/traffic/services/5/incidentDetails?${params}`,
      { signal },
    );
    if (res.status === 401 || res.status === 403) {
      tripIncidentCircuit(
        `HTTP ${res.status} Insufficient credits / forbidden`,
        3_600_000,
      );
      throw new Error(`HTTP ${res.status}`);
    }
    if (res.status === 429) {
      tripIncidentCircuit('HTTP 429 Rate limited', 900_000);
      throw new Error('HTTP 429');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await readResponseJsonCapped(
      res,
      INCIDENTS_MAX_RESPONSE_BYTES,
      signal,
    );
    const incidents = [];
    for (const feature of data?.incidents || []) {
      const row = normalizeTomTomIncident(feature);
      if (row) incidents.push(row);
    }
    return incidents;
  }

  async function loadTomTomIncidents() {
    if (!incidentsInflight) {
      incidentsInflight = fetchTomTomIncidents()
        .then((incidents) => {
          incidentsCache = { at: Date.now(), incidents };
          return incidentsCache;
        })
        .finally(() => {
          incidentsInflight = null;
        });
    }
    return incidentsInflight;
  }

  const installMiddleware = (server) => {
    server.middlewares.use('/api/tomtom', async (req, res) => {
      // Gate first: a cross-site <img>/fetch must not reach the budget counter.
      if (admitSameSite(req, res)) return;
      // Sanitized responses only (proxy/security baseline): no upstream
      // error details, and never echo the key or the upstream URL.
      const sendJson = (status, obj, extraHeaders = {}) => {
        if (res.headersSent) return;
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          ...extraHeaders,
        });
        res.end(JSON.stringify(obj));
      };
      // x-tomtom-fetched-at is when the proxy fetched the tile (ms since the
      // epoch), so a client handed a STALE-* copy can say how old it is.
      const sendTile = (entry, cacheStatus) => {
        if (res.headersSent) return;
        res.writeHead(200, {
          'Content-Type': 'application/x-protobuf',
          'Cache-Control': 'no-store',
          'x-tomtom-cache': cacheStatus,
          'x-tomtom-fetched-at': String(Math.round(entry.at)),
        });
        res.end(entry.buf);
      };

      try {
        await loadBudgetOnce();
        const urlPath = String(req.url || '').split('?')[0];
        const now = Date.now();

        if (urlPath === '/status') {
          const hasKey = Boolean(process.env.TOMTOM_API_KEY);
          const b = currentBudget();
          sendJson(200, {
            hasKey,
            authFailed: tileAuthCircuitOpen(),
            ...(tileAuthCircuitOpen() ? { authStatus: tileAuthStatus } : {}),
            dailyCount: b.count,
            budget: dailyBudgetLimit(),
            date: b.date,
          });
          return;
        }

        if (urlPath === '/incidents') {
          const hasKey = Boolean(process.env.TOMTOM_API_KEY);
          if (!hasKey) {
            sendJson(200, {
              configured: false,
              incidents: [],
              error: null,
              age_s: null,
              attribution:
                'Traffic & roadway monitoring by Cape Dispatch & TomTom',
            });
            return;
          }
          const fresh =
            incidentsCache &&
            now - incidentsCache.at < INCIDENTS_TTL_MS &&
            !incidentCircuitOpen();
          if (fresh) {
            sendJson(200, {
              configured: true,
              incidents: incidentsCache.incidents,
              error: null,
              age_s: Math.floor((now - incidentsCache.at) / 1000),
              budget: { circuit_open: false },
              attribution:
                'Traffic & roadway monitoring by Cape Dispatch & TomTom',
            });
            return;
          }
          try {
            if (incidentCircuitOpen() && incidentsCache) {
              sendJson(200, {
                configured: true,
                incidents: incidentsCache.incidents,
                error: null,
                age_s: Math.floor((now - incidentsCache.at) / 1000),
                budget: {
                  circuit_open: true,
                  reason: circuitReason,
                },
                attribution:
                  'Traffic & roadway monitoring by Cape Dispatch & TomTom',
              });
              return;
            }
            const entry = await loadTomTomIncidents();
            sendJson(200, {
              configured: true,
              incidents: entry.incidents,
              error: null,
              age_s: Math.floor((now - entry.at) / 1000),
              budget: { circuit_open: incidentCircuitOpen() },
              attribution:
                'Traffic & roadway monitoring by Cape Dispatch & TomTom',
            });
          } catch (err) {
            if (incidentsCache) {
              sendJson(200, {
                configured: true,
                incidents: incidentsCache.incidents,
                error: null,
                age_s: Math.floor((now - incidentsCache.at) / 1000),
                budget: {
                  circuit_open: incidentCircuitOpen(),
                  reason: circuitReason,
                },
                stale: true,
                attribution:
                  'Traffic & roadway monitoring by Cape Dispatch & TomTom',
              });
            } else {
              sendJson(502, { error: 'upstream' });
            }
          }
          return;
        }

        const m = urlPath.match(/^\/flow\/(\d+)\/(\d+)\/(\d+)\.pbf$/);
        if (!m) {
          sendJson(404, { error: 'not_found' });
          return;
        }
        const z = Number(m[1]);
        const x = Number(m[2]);
        const y = Number(m[3]);
        if (!isValidTomTomTile(z, x, y)) {
          sendJson(400, { error: 'invalid_tile' });
          return;
        }
        if (!process.env.TOMTOM_API_KEY) {
          sendJson(503, { error: 'no_key' });
          return;
        }

        const key = `${z}/${x}/${y}`;

        let entry = mem.get(key);
        if (!entry) {
          entry = await readDiskTile(key);
          if (entry) memSet(key, entry);
        }
        // Fresh cache hit — never counts against the budget.
        if (entry && now - entry.at < TILE_TTL_MS) {
          sendTile(entry, 'HIT');
          return;
        }

        // Auth circuit open (key rejected earlier): no upstream attempt and
        // no budget spent until it closes — stale beats empty, as ever.
        if (tileAuthCircuitOpen()) {
          if (entry) {
            sendTile(entry, 'STALE-AUTH');
          } else {
            sendJson(503, { error: 'auth' });
          }
          return;
        }

        // Budget governor: over the soft cap, last-good data beats a dead layer.
        if (isTomTomOverBudget(currentBudget(), dailyBudgetLimit())) {
          if (entry) {
            sendTile(entry, 'STALE-BUDGET');
          } else {
            sendJson(429, { error: 'budget' });
          }
          return;
        }

        // Stale or missing → refresh, single-flight per tile.
        if (!inflight.has(key)) {
          inflight.set(
            key,
            fetchUpstream(z, x, y)
              .then(async (buf) => {
                const fresh = { at: Date.now(), buf };
                memSet(key, fresh);
                await writeDiskTile(key, buf);
                return fresh;
              })
              .catch((err) => {
                const authMatch = /^HTTP (401|403)$/.exec(
                  String(err?.message || ''),
                );
                if (authMatch) tripTileAuthCircuit(Number(authMatch[1]));
                console.warn(
                  `[tomtom-proxy] ${key} fetch failed (${err?.message || err}) — serving stale if any`,
                );
                return null;
              })
              .finally(() => inflight.delete(key)),
          );
        }
        const fresh = await inflight.get(key);
        if (fresh) {
          sendTile(fresh, 'MISS');
        } else if (entry) {
          sendTile(entry, 'STALE-ERROR'); // upstream down — stale beats empty
        } else {
          sendJson(502, { error: 'upstream' });
        }
      } catch (err) {
        console.warn('[tomtom-proxy] error:', err?.message || err);
        sendJson(500, { error: 'proxy' });
      }
    });
  };
  return {
    name: 'tomtom-proxy',
    configureServer: installMiddleware,
    configurePreviewServer: installMiddleware,
  };
}
