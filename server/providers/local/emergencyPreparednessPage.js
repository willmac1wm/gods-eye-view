/**
 * Emergency Preparedness service page:
 *   GET / HEAD  /emergency-preparedness
 *
 * Includes:
 *   - Active county notices slot (Code Blue / warming-center notices ONLY
 *     when actually present in existing server-side news/alert stores;
 *     renders nothing when none is present and never invents a notice).
 *   - Watchlist alerts signup form (service=watchlist: my street /
 *     my child's school / my second home; address; contact).
 *   - Address-level flood and storm readiness explanation.
 *   - Plain-words preparedness checklists (hurricane, nor'easter,
 *     flooding, extended power outage).
 *   - Post-storm timestamped incident proof (paid follow-on service)
 *     linking to and containing the intake form with service=incident-proof.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { WATCH_TYPES } from './intake.js';
import {
  artworkSlot,
  escapeHtml,
  renderIntakeForm,
  renderServicePageShell,
} from './servicePageShell.js';

const NOTICE_MATCH_RE =
  /\b(?:code\s*blue|warming\s*(?:center|centre|station|shelter)s?)\b/i;
const INACTIVE_STATUSES = new Set(['cleared', 'resolved', 'expired', 'closed']);
const NOTICE_MAX_AGE_MS = 48 * 3600 * 1000;

function isFreshTimestamp(raw, nowMs) {
  if (!raw) return true;
  const parsed = Date.parse(String(raw));
  if (!Number.isFinite(parsed)) return true;
  return (
    nowMs - parsed <= NOTICE_MAX_AGE_MS && parsed - nowMs <= 24 * 3600 * 1000
  );
}

function safeHref(url) {
  const text = String(url || '').trim();
  return /^https?:\/\//i.test(text) ? text : null;
}

/**
 * Filter existing server-side alerts and local news for active Code Blue or
 * warming-center notices. Returns [] when none are present — never invents
 * a notice.
 */
export function collectActiveCountyNotices({
  alerts = [],
  news = [],
  nwsAlerts = [],
  now = Date.now(),
} = {}) {
  const results = [];
  const seen = new Set();

  const pushIfUnique = (item) => {
    const title = String(item.title || '').trim();
    if (!title) return;
    const key = title.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      title,
      summary: String(item.summary || '').trim() || null,
      source: String(item.source || '').trim() || null,
      at: item.at || null,
      url: safeHref(item.url),
    });
  };

  for (const a of Array.isArray(alerts) ? alerts : []) {
    if (!a || typeof a !== 'object') continue;
    const status = String(a.status || '').toLowerCase();
    if (INACTIVE_STATUSES.has(status)) continue;
    const text = `${a.title || ''} ${a.summary || ''}`;
    if (!NOTICE_MATCH_RE.test(text)) continue;
    const stamp = a.last_seen || a.alerted_at || a.first_seen || a.observedAt;
    if (!isFreshTimestamp(stamp, now)) continue;
    pushIfUnique({
      title: a.title,
      summary: a.summary,
      source:
        Array.isArray(a.sources) && a.sources.length
          ? a.sources.join(', ')
          : a.source || 'County alert feed',
      at: stamp || null,
      url: Array.isArray(a.urls) ? a.urls[0] : a.url,
    });
  }

  for (const f of Array.isArray(nwsAlerts) ? nwsAlerts : []) {
    if (!f || typeof f !== 'object') continue;
    const text = `${f.title || ''} ${f.headline || ''} ${f.description || ''}`;
    if (!NOTICE_MATCH_RE.test(text)) continue;
    pushIfUnique({
      title: f.headline || f.title,
      summary: f.areaDesc ? `Area: ${f.areaDesc}` : f.description,
      source: f.sender || 'National Weather Service',
      at: f.observedAt || f.effective || null,
      url: f.link,
    });
  }

  for (const item of Array.isArray(news) ? news : []) {
    if (!item || typeof item !== 'object') continue;
    const text = `${item.title || ''} ${item.summary || ''}`;
    if (!NOTICE_MATCH_RE.test(text)) continue;
    const stamp = item.published_at || item.observedAt || item.created_at;
    if (!isFreshTimestamp(stamp, now)) continue;
    pushIfUnique({
      title: item.title,
      summary: item.summary,
      source: item.source || item.publisher || 'Local news feed',
      at: stamp || null,
      url: item.url || item.link,
    });
  }

  return results;
}

function renderActiveNoticesSlot(notices) {
  if (!Array.isArray(notices) || !notices.length) return '';
  const items = notices
    .map((n) => {
      const link = n.url
        ? ` — <a href="${escapeHtml(n.url)}" rel="noopener noreferrer">Source notice</a>`
        : '';
      const meta = [n.source, n.at].filter(Boolean).join(' · ');
      return (
        `<li><strong>${escapeHtml(n.title)}</strong>` +
        (n.summary ? `<br><span>${escapeHtml(n.summary)}</span>` : '') +
        (meta ? `<br><small class="muted">${escapeHtml(meta)}</small>` : '') +
        `${link}</li>`
      );
    })
    .join('\n');
  return `<section class="card notice-active" aria-label="Active county notices">
      <h2>Active county notices</h2>
      <p>The following Code Blue or warming-center notice is currently in our county alert and news feeds:</p>
      <ul>${items}</ul>
    </section>`;
}

export function renderEmergencyPreparednessHtml({ activeNotices = [] } = {}) {
  const watchOptions = WATCH_TYPES.map(
    (w) =>
      `<option value="${escapeHtml(w.value)}">${escapeHtml(w.label)}</option>`,
  ).join('\n            ');

  const body = `
    <section class="page-hero">
      <p class="eyebrow">Emergency Preparedness</p>
      <h1>Know your address before the tide and wind arrive.</h1>
      <p class="lead">Plain-English storm checklists for Cape May County, address-level flood readiness, and watchlist alerts for the places you care about most.</p>
      ${artworkSlot('emergency-preparedness-hero', 'Emergency Preparedness illustration')}
      <div class="cta-row">
        <a class="btn" href="#watchlist-signup">Sign up for watchlist alerts</a>
        <a class="btn is-quiet" href="#incident-proof">Post-storm incident proof</a>
      </div>
    </section>

    <div class="card emergency-banner">
      <strong>Not a 9-1-1 service:</strong> In an immediate emergency, dial <strong>9-1-1</strong> and follow official instructions from the Cape May County Office of Emergency Management and the National Weather Service.
    </div>

    ${renderActiveNoticesSlot(activeNotices)}

    ${renderIntakeForm({
      service: 'watchlist',
      id: 'watchlist-signup',
      heading: 'Watchlist alerts signup',
      intro:
        'Tell us the Cape May County address you want to watch — your street, your child’s school, or your second home — and how to reach you.',
      submitLabel: 'Join watchlist alerts',
      addressLabel: 'Address to watch in Cape May County',
      addressRequired: true,
      detailsLabel: 'Notes (optional)',
      detailsPlaceholder:
        'Optional: mention nearby cross streets, low-lying roads, or anything we should know.',
      extraFieldsHtml: `<label class="field"><span>What are you watching?</span>
          <select name="watchType" required>
            <option value="">Choose one…</option>
            ${watchOptions}
          </select>
        </label>`,
      allowPhotos: false,
    })}

    <section class="card">
      <h2>Address-level flood and storm readiness</h2>
      <p>In Cape May County, flood risk changes block by block. Back-bay streets on the barrier islands often hold water hours after ocean surf eases, while mainland low spots can cut off routes to causeways during spring tides or heavy rain.</p>
      <p>Before storm season, look up your parcel in <a href="/property">Property File</a> to check its FEMA flood zone and ground elevation, and watch live NOAA tide gauges, NWS warnings, and road closures on the <a href="/">Live Map</a>. Never drive through standing water or around barricades.</p>
      ${artworkSlot('emergency-preparedness-readiness', 'Address-level coastal flood readiness artwork')}
    </section>

    <section class="card">
      <h2>Preparedness checklists</h2>
      <p>Keep these simple checklists handy before the forecast turns.</p>
      <div class="grid">
        <article class="card">
          <h3>Hurricane</h3>
          <ul>
            <li>Know your town&rsquo;s evacuation zone and two ways off the island or peninsula.</li>
            <li>Keep fuel tanks at least half full once a storm enters the Atlantic track.</li>
            <li>Pack prescriptions, IDs, insurance policies, phone chargers, and cash in a waterproof bag.</li>
            <li>Bring in patio furniture, grills, trash cans, and loose yard items before gusts build.</li>
            <li>Plan early for pets, medical devices, and older neighbors who may need a ride.</li>
          </ul>
        </article>
        <article class="card">
          <h3>Nor&rsquo;easter</h3>
          <ul>
            <li>Check the next three high-tide cycles — multi-day onshore winds stack water in the back bays.</li>
            <li>Move cars to higher ground before the tide rises, not after streets start filling.</li>
            <li>Clear storm drains, gutters, and sump-pump discharge lines before heavy rain starts.</li>
            <li>Check coastal causeway advisories before crossing between mainland and barrier islands.</li>
          </ul>
        </article>
        <article class="card">
          <h3>Flooding</h3>
          <ul>
            <li>Move valuables, tools, and chemicals off garage and ground-level floors.</li>
            <li>Photograph ground-floor rooms, mechanicals, and vehicles beforehand for insurance records.</li>
            <li>Never walk or drive through floodwater — salt water damages vehicles fast and hides open hazards.</li>
            <li>Shut off electricity to ground-level circuits only if it is safe and dry to reach the panel.</li>
          </ul>
        </article>
        <article class="card">
          <h3>Extended power outage</h3>
          <ul>
            <li>Store drinking water, ready-to-eat food, flashlights, extra batteries, and a battery radio.</li>
            <li>Keep portable battery packs charged for phones and medical necessities.</li>
            <li>Run generators outdoors only, far from doors, windows, and vents — never inside a garage.</li>
            <li>Keep refrigerator and freezer doors closed to hold cold air as long as possible.</li>
            <li>Check on neighbors and watch for official municipal or county warming and charging centers.</li>
          </ul>
        </article>
      </div>
      ${artworkSlot('emergency-preparedness-checklists', 'Storm checklists artwork')}
    </section>

    <section class="card upsell-note">
      <h2>Post-storm timestamped incident proof</h2>
      <p>Need clear, timestamped documentation after a hurricane, nor&rsquo;easter, or coastal flood? We offer a paid post-storm incident proof service with dated exterior condition photos and local event context for insurance claims or absentee owners.</p>
      <p><strong>Pricing:</strong> Ask for a quote below. Let us know your address and what happened after the storm.</p>
      <p><a class="btn is-quiet" href="#incident-proof">Request post-storm incident proof</a></p>
    </section>

    ${renderIntakeForm({
      service: 'incident-proof',
      id: 'incident-proof',
      heading: 'Request post-storm timestamped incident proof',
      intro:
        'Paid follow-on service — ask for a quote. Share the Cape May County address, what storm damage or flooding you need documented, and any photos you already have.',
      submitLabel: 'Request incident proof',
      addressLabel: 'Property address in Cape May County',
      addressRequired: true,
      detailsLabel: 'What needs to be documented?',
      detailsPlaceholder:
        'Describe the storm date, visible damage or water line, and whether you are local or out of town.',
      allowPhotos: true,
    })}
  `;
  return renderServicePageShell({
    title: 'Emergency Preparedness',
    activeSlug: 'emergency-preparedness',
    bodyHtml: body,
  });
}

export function createEmergencyPreparednessPageHandler({
  getAlerts = async () => [],
  getNews = async () => [],
  getNwsAlerts = async () => [],
  now = () => Date.now(),
} = {}) {
  return async function handleEmergencyPreparednessRequest(req, res) {
    let pathname = '/';
    try {
      pathname =
        new URL(req.url || '/', 'http://localhost').pathname.replace(
          /\/+$/,
          '',
        ) || '/';
    } catch {
      return false;
    }
    if (pathname !== '/emergency-preparedness') return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
      });
      res.end('Method Not Allowed');
      return true;
    }
    const [alerts, news, nwsAlerts] = await Promise.all([
      Promise.resolve()
        .then(() => getAlerts())
        .catch(() => []),
      Promise.resolve()
        .then(() => getNews())
        .catch(() => []),
      Promise.resolve()
        .then(() => getNwsAlerts())
        .catch(() => []),
    ]);
    const activeNotices = collectActiveCountyNotices({
      alerts,
      news,
      nwsAlerts,
      now: now(),
    });
    res.writeHead(200, {
      ...BROWSER_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=120',
    });
    res.end(
      req.method === 'HEAD'
        ? undefined
        : renderEmergencyPreparednessHtml({ activeNotices }),
    );
    return true;
  };
}

export const handleEmergencyPreparednessRequest =
  createEmergencyPreparednessPageHandler();

export function installEmergencyPreparednessRoutes(server, deps = {}) {
  const handler = createEmergencyPreparednessPageHandler(deps);
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ error: 'Emergency Preparedness page failed.' }),
          );
        }
      });
  });
}
