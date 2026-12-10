// Same-origin NOAA Aviation Weather Center SIGMET proxy.
// aviationweather.gov does not send CORS headers, so the browser layer
// fetches /api/aviation/isigmet and this plugin is the only upstream hop.
//
// Hardening (Dec 10): AWC hiccups are brief but the old proxy relayed every
// one straight to the browser as a 502, which flipped the layer to
// UNAVAILABLE ("AWC network error") until the next 3-minute poll. The proxy
// now keeps the last good body and serves it stale through an outage:
//   - a fresh copy (< FRESH_MS) is served without touching upstream;
//   - a failed refresh is retried once after a short pause (network errors
//     and 5xx only — a 4xx will not heal in a second);
//   - while upstream is failing, the last good body is served as STALE for
//     up to STALE_MAX_MS, so the layer degrades honestly instead of dying;
//   - only a failure with nothing cached (or a cache older than
//     STALE_MAX_MS) surfaces as a 502.
const SIGMET_UPSTREAM_URL =
  'https://aviationweather.gov/api/data/isigmet?format=geojson';
const TIMEOUT_MS = 15000;
/** Serve the cached body without an upstream call while younger than this. */
const FRESH_MS = 60_000;
/** Never serve a cached body older than this; SIGMETs are valid for hours. */
const STALE_MAX_MS = 30 * 60_000;
/** Pause before the single retry of a failed refresh. */
const RETRY_DELAY_MS = 1_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sigmetProxy({ fetchImpl = fetch, now = Date.now } = {}) {
  /** @type {{body: Buffer, contentType: string, status: number, at: number} | null} */
  let cache = null;
  /** @type {Promise<object> | null} Single-flight refresh. */
  let inflight = null;

  async function fetchUpstreamOnce() {
    const upstream = await fetchImpl(SIGMET_UPSTREAM_URL, {
      headers: {
        Accept: 'application/geo+json, application/json',
        'User-Agent': 'gods-eye-view-sigmet-proxy',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    return {
      status: upstream.status,
      contentType:
        upstream.headers.get('content-type') || 'application/geo+json',
      body,
    };
  }

  /** One refresh: a retryable failure earns exactly one second attempt. */
  async function refresh() {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(RETRY_DELAY_MS);
      try {
        const result = await fetchUpstreamOnce();
        if (result.status >= 200 && result.status < 300) {
          cache = { ...result, at: now() };
          return { ok: true, ...result };
        }
        // AWC answered with a client error: relay it as-is (it will not
        // heal in 1 s). A server error earns the retry, then the cache.
        if (result.status < 500) return { ok: false, ...result };
        lastError = new Error(`AWC HTTP ${result.status}`);
      } catch (error) {
        lastError = error;
      }
    }
    return { ok: false, error: lastError };
  }

  const install = (server) => {
    server.middlewares.use('/api/aviation/isigmet', async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET, HEAD');
        res.end();
        return;
      }
      const send = (result, cacheStatus, ageMs = 0) => {
        res.statusCode = result.status;
        res.setHeader('Content-Type', result.contentType);
        res.setHeader(
          'Cache-Control',
          cacheStatus === 'STALE' ? 'no-store' : 'public, max-age=60',
        );
        res.setHeader('X-Sigmet-Cache', cacheStatus);
        if (cacheStatus === 'STALE')
          res.setHeader(
            'X-Sigmet-Age-Ms',
            String(Math.max(0, Math.round(ageMs))),
          );
        res.end(req.method === 'HEAD' ? undefined : result.body);
      };
      const sendUnavailable = () => {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'sigmet upstream unavailable' }));
      };
      try {
        const at = now();
        if (cache && at - cache.at < FRESH_MS) {
          send(cache, 'HIT');
          return;
        }
        inflight ??= refresh().finally(() => {
          inflight = null;
        });
        const result = await inflight;
        if (result.ok) {
          send(result, 'MISS');
          return;
        }
        // A non-retryable AWC status (4xx) is relayed as before.
        if (result.status !== undefined) {
          send(result, 'MISS');
          return;
        }
        // Refresh failed: the last good body beats an error for as long
        // as it stays plausible, so a transient AWC outage degrades the
        // layer instead of flipping it to UNAVAILABLE.
        const age = cache ? now() - cache.at : Infinity;
        if (cache && age <= STALE_MAX_MS) {
          console.warn(
            `[sigmet-proxy] upstream unavailable (${result.error?.message || 'error'}); serving stale cache (${Math.round(age / 1000)}s old)`,
          );
          send(cache, 'STALE', age);
          return;
        }
        sendUnavailable();
      } catch {
        const age = cache ? now() - cache.at : Infinity;
        if (cache && age <= STALE_MAX_MS) {
          send(cache, 'STALE', age);
          return;
        }
        sendUnavailable();
      }
    });
  };
  return {
    name: 'sigmet-proxy',
    configureServer: install,
    configurePreviewServer: install,
  };
}
