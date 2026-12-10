import {
  coalesceProxyRequest,
  readResponseTextCapped,
} from '../common/http.js';

/**
 * Vite plugin: military aircraft proxy with a 12 s response cache and two
 * interchangeable upstreams — adsb.lol (/v2/mil) and the adsb.fi open-data
 * mirror of the same feed (Dec 10 hardening).
 *
 * Serves GET /api/military. adsb.lol rate-limits the shared egress IP in
 * bursts, which used to leave the layer STALE for long stretches even though
 * the identical feed was reachable elsewhere: a failed adsb.lol attempt now
 * falls over to adsb.fi before anything is served stale, and after a 429 the
 * mirror is tried first until adsb.lol's cooldown passes. When every
 * upstream fails — a thrown fetch OR a non-OK status such as 429 — the proxy
 * serves its cached body as STALE instead of relaying the failure, and it
 * backs off from upstream for the Retry-After period (bounded) so a rate
 * limit is never hammered mid-cooldown. A failure with nothing cached is
 * relayed as-is.
 *
 * Why the non-OK case matters: the browser layer treats a relayed 429 as a
 * 45 s cooldown during which EVERY refresh (the 15 s poll and any tracking
 * resolve) reports "adsb.lol rate limited", which the global status chip
 * renders as LOAD FAILED while the map is still fully populated.
 *
 * @returns {import('vite').Plugin}
 */
export function adsbLolProxy() {
  /** @type {string|null} Cached upstream JSON body. */
  let _cache = null;
  /** @type {string} Provider the cached body came from. */
  let _cacheSource = 'adsb.lol';
  const inFlight = new Map();
  /** @type {number} Epoch-ms when the cache was populated. */
  let _cacheAt = 0;
  /** @type {number} Epoch-ms until which upstream is not contacted. */
  let _cooldownUntil = 0;
  /** @type {number} Upstream status that started the current cooldown. */
  let _cooldownStatus = 0;
  /** @type {number} Epoch-ms until which adsb.fi is tried before adsb.lol. */
  let _lolCooldownUntil = 0;
  /** Response cache TTL (ms). */
  const CACHE_MS = 12000;
  /** Upstream deadline (ms); the fetch previously had none and could hang a poll. */
  const UPSTREAM_TIMEOUT_MS = 12000;
  /** /v2/mil measures ~67 KB; a relayed error page is bounded by the same cap. */
  const ADSBLOL_MIL_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
  /** Cooldown after a 429 when upstream sends no usable Retry-After (ms). */
  const RATE_LIMIT_COOLDOWN_MS = 30000;
  /** Cooldown after a 5xx (ms). */
  const SERVER_ERROR_COOLDOWN_MS = 15000;
  /** Bounds for an upstream-supplied Retry-After (ms). */
  const COOLDOWN_MIN_MS = 5000;
  const COOLDOWN_MAX_MS = 120000;
  /** Minimum time adsb.fi leads after an adsb.lol 429 (ms). */
  const LOL_FAILOVER_MIN_MS = 60000;

  /** The same military feed from two independent operators. */
  const UPSTREAMS = [
    {
      source: 'adsb.lol',
      url: 'https://api.adsb.lol/v2/mil',
      userAgent: 'gods-eye-view-adsblol-proxy/1.0',
    },
    {
      source: 'adsb.fi',
      url: 'https://opendata.adsb.fi/api/v2/mil',
      userAgent: 'gods-eye-view-adsbfi-proxy/1.0',
    },
  ];

  const clampCooldown = (ms) =>
    Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, ms));

  /** Cooldown (ms) an upstream failure earns, honouring Retry-After when sane. */
  function cooldownFor(upstream, now) {
    const raw = upstream.headers?.get?.('retry-after');
    if (raw) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds > 0)
        return clampCooldown(seconds * 1000);
      const at = Date.parse(raw);
      if (Number.isFinite(at) && at > now) return clampCooldown(at - now);
    }
    return upstream.status === 429
      ? RATE_LIMIT_COOLDOWN_MS
      : SERVER_ERROR_COOLDOWN_MS;
  }

  function serve(res, status, body, cacheStatus, extra = {}, source) {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Feed-Source': source || _cacheSource,
      'X-Feed-Cache': cacheStatus,
      ...(['HIT', 'STALE'].includes(cacheStatus)
        ? {
            'X-Feed-Age-Ms': String(Math.max(0, Date.now() - _cacheAt)),
          }
        : {}),
      ...extra,
    });
    res.end(body);
  }

  const installMiddleware = (server) => {
    server.middlewares.use('/api/military', async (req, res, next) => {
      try {
        // This mount also matches its /track route, served by its own handler.
        if (new URL(req.url || '/', 'http://localhost').pathname !== '/')
          return next();
        const now = Date.now();
        if (_cache && now - _cacheAt < CACHE_MS) {
          serve(res, 200, _cache, 'HIT');
          return;
        }
        if (now < _cooldownUntil) {
          const retryAfter = String(
            Math.ceil((_cooldownUntil - Date.now()) / 1000),
          );
          if (_cache) {
            serve(res, 200, _cache, 'STALE', {
              'X-ADS-B-Upstream-Status': String(_cooldownStatus),
              'X-ADS-B-Retry-After-Seconds': retryAfter,
            });
            return;
          }
          serve(
            res,
            _cooldownStatus || 503,
            JSON.stringify({ error: 'adsb.lol upstream cooling down' }),
            'NONE',
            { 'Retry-After': retryAfter },
            'adsb.lol',
          );
          return;
        }
        const refresh = coalesceProxyRequest(inFlight, 'global', async () => {
          const result = (status, body, cacheStatus, extra = {}, source) => ({
            status,
            body,
            cacheStatus,
            extra,
            source,
          });
          // After an adsb.lol rate limit the mirror leads until the
          // failover window passes; otherwise adsb.lol stays primary.
          const ordered =
            Date.now() < _lolCooldownUntil
              ? [UPSTREAMS[1], UPSTREAMS[0]]
              : UPSTREAMS;
          /** First 429/5xx seen, for the shared cooldown if all fail. */
          let rateFailure = null;
          /** First non-rate-limit error response, relayed if nothing works. */
          let relay = null;
          let lastError = null;
          for (const upstreamDef of ordered) {
            const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
            let upstream;
            try {
              upstream = await fetch(upstreamDef.url, {
                headers: { 'User-Agent': upstreamDef.userAgent },
                signal,
              });
            } catch (error) {
              lastError = error;
              continue;
            }
            if (upstream.ok) {
              const body = await readResponseTextCapped(
                upstream,
                ADSBLOL_MIL_MAX_RESPONSE_BYTES,
                signal,
              );
              _cache = body;
              _cacheSource = upstreamDef.source;
              _cacheAt = Date.now();
              _cooldownUntil = 0;
              _cooldownStatus = 0;
              if (upstreamDef.source === 'adsb.lol') _lolCooldownUntil = 0;
              return result(200, body, 'MISS', {}, upstreamDef.source);
            }
            if (upstream.status === 429 || upstream.status >= 500) {
              const failedAt = Date.now();
              if (upstreamDef.source === 'adsb.lol') {
                _lolCooldownUntil =
                  failedAt +
                  Math.max(
                    cooldownFor(upstream, failedAt),
                    upstream.status === 429 ? LOL_FAILOVER_MIN_MS : 0,
                  );
              }
              rateFailure ??= { upstream, failedAt };
              // Do not wait for a failing response body before trying the
              // next upstream or serving usable data.
              upstream.body?.cancel().catch(() => {});
              continue;
            }
            if (!relay) {
              const body = await readResponseTextCapped(
                upstream,
                ADSBLOL_MIL_MAX_RESPONSE_BYTES,
                signal,
              );
              relay = {
                status: upstream.status,
                body,
                source: upstreamDef.source,
              };
            }
          }
          if (rateFailure) {
            const { upstream, failedAt } = rateFailure;
            _cooldownUntil = failedAt + cooldownFor(upstream, failedAt);
            _cooldownStatus = upstream.status;
            console.warn(
              `[adsb.lol Proxy] all upstreams failed (first: ${upstream.status}); cooling down ${Math.round((_cooldownUntil - Date.now()) / 1000)} s${_cache ? ', serving stale' : ''}`,
            );
            if (_cache) {
              return result(200, _cache, 'STALE', {
                'X-ADS-B-Upstream-Status': String(upstream.status),
                'X-ADS-B-Retry-After-Seconds': String(
                  Math.ceil((_cooldownUntil - Date.now()) / 1000),
                ),
              });
            }
            return result(
              upstream.status,
              JSON.stringify({ error: 'adsb.lol upstream cooling down' }),
              'NONE',
              {
                'Retry-After': String(
                  Math.ceil((_cooldownUntil - Date.now()) / 1000),
                ),
              },
              'adsb.lol',
            );
          }
          if (relay)
            return result(relay.status, relay.body, 'MISS', {}, relay.source);
          throw lastError || new Error('all military upstreams failed');
        });
        const response = await refresh.promise;
        serve(
          res,
          response.status,
          response.body,
          response.cacheStatus,
          response.extra,
          response.source,
        );
      } catch (e) {
        console.error('[adsb.lol Proxy]', e.message);
        if (_cache) {
          serve(res, 200, _cache, 'STALE');
          return;
        }
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'ADS-B proxy error' }));
      }
    });
  };
  return {
    name: 'adsblol-proxy',
    configureServer: installMiddleware,
    configurePreviewServer: installMiddleware,
  };
}
