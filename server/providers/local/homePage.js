/**
 * Home page:
 *   GET / HEAD  /home            the landing page (live-map hero, Daily
 *                                Dispatch AM/PM cards, 5 service summaries,
 *                                and member sign-in)
 *   GET         /home/app.js     its small client script (CSP: script-src 'self')
 *
 * Server-rendered like the other light pages — never embeds Cesium or any
 * heavy map library. Above the fold, the live-map hero panel fetches open
 * incident counts client-side from /api/firewire/incidents (incidents whose
 * status is not cleared). If that fetch fails, the hero still renders cleanly
 * with the live-map CTA and no invented count.
 *
 * The AM/PM cards read the Daily Dispatch editions store (dailyBroadcast.js).
 * Sign-in itself is the existing /login page (auth.js); the client script
 * personalizes #signin-slot when /api/auth/me says a member is signed in.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import { broadcastStoreDir, createBroadcastStore } from './dailyBroadcast.js';
import { lighthouseMarkSvg } from './lighthouseMark.js';
import { DARK_BRAND_CSS, artworkSlot, escapeHtml } from './servicePageShell.js';

const dateLine = (iso) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(new Date(iso));

export const HOME_CLIENT_JS = `
fetch('/api/auth/me').then((r) => r.ok ? r.json() : null).then((me) => {
  if (!me || !me.user) return;
  const slot = document.getElementById('signin-slot');
  if (!slot) return;
  const name = me.user.displayName || me.user.email || 'Member';
  slot.innerHTML = '';
  const p = document.createElement('p');
  p.textContent = 'Signed in as ' + name + '.';
  const links = document.createElement('p');
  const a1 = document.createElement('a');
  a1.href = '/account'; a1.textContent = 'My account';
  const a2 = document.createElement('a');
  a2.href = '/logout'; a2.textContent = 'Sign out';
  links.append(a1, document.createTextNode(' · '), a2);
  slot.append(p, links);
  const nav = document.getElementById('nav-signin');
  if (nav) { nav.textContent = 'My account'; nav.href = '/account'; }
}).catch(() => {});

fetch('/api/firewire/incidents').then((r) => r.ok ? r.json() : null).then((data) => {
  if (!data || !Array.isArray(data.incidents)) return;
  const open = data.incidents.filter((item) => {
    const status = String(item && item.status || '').toLowerCase();
    return status !== 'cleared';
  });
  const badge = document.getElementById('hero-incident-count');
  const nowLine = document.getElementById('hero-happening-now');
  if (badge) {
    badge.hidden = false;
    badge.textContent = open.length === 0
      ? 'No open scanner incidents right now'
      : open.length + ' open ' + (open.length === 1 ? 'incident' : 'incidents') + ' in Cape May County right now';
  }
  if (nowLine) {
    if (open.length === 0) {
      nowLine.textContent = 'Weather alerts, tides, aircraft, boats, and road feeds are live on the map.';
    } else {
      const top = open.slice(0, 2).map((item) => {
        const label = String(item.call_type_label || item.title || 'Active call').trim();
        const town = String(item.municipality || '').trim();
        return town ? label + ' in ' + town : label;
      });
      nowLine.textContent = 'Happening now: ' + top.join(' · ') + '.';
    }
  }
}).catch(() => {});
`;

function editionCard(kind, edition) {
  const label = kind === 'morning' ? 'AM Report' : 'PM Report';
  const when =
    kind === 'morning'
      ? 'Written after the 8:00 AM eval, from the night just passed.'
      : 'Written after the 8:00 PM eval, from the day just passed.';
  if (!edition) {
    return (
      `<section class="card report"><h3>${label}</h3><p>${when}</p>` +
      `<p class="muted">No ${kind} edition yet — the first one lands right after the next ${kind === 'morning' ? '8:00 AM' : '8:00 PM'} eval.</p></section>`
    );
  }
  return (
    `<section class="card report"><h3>${label} — ${escapeHtml(dateLine(edition.passAt))}</h3>` +
    `<p class="headline-sm">${escapeHtml(edition.headline)}</p>` +
    `<p>${escapeHtml(edition.deck)}</p>` +
    `<p><a class="btn is-quiet" href="/dispatch?edition=${encodeURIComponent(edition.id)}">Read this edition</a></p></section>`
  );
}

function latestRecapLinks(editions) {
  const recent = (Array.isArray(editions) ? editions : []).slice(0, 2);
  if (!recent.length) return '';
  const items = recent
    .map(
      (e) =>
        `<li><a href="/dispatch?edition=${encodeURIComponent(e.id)}">${e.kind === 'morning' ? 'Morning' : 'Evening'} (${escapeHtml(dateLine(e.passAt))}): ${escapeHtml(e.headline)}</a></li>`,
    )
    .join('');
  return `<ul class="recap-links">${items}</ul>`;
}

const HOME_EXTRA_CSS = `
  .live-hero {
    background: radial-gradient(circle at top right, rgba(56, 189, 248, 0.14), transparent 58%),
      linear-gradient(180deg, var(--bg-deep), var(--panel));
    border: 1px solid rgba(56, 189, 248, 0.35);
    border-radius: 16px;
    padding: 28px 24px;
    margin-bottom: 22px;
  }
  .live-hero-top {
    display: flex;
    align-items: center;
    gap: 18px;
    flex-wrap: wrap;
    margin-bottom: 14px;
  }
  .live-hero .lh-mark { width: 76px; height: 76px; }
  .live-hero h1 { font-size: 2.25rem; margin: 0 0 6px; }
  .hero-status-pill {
    display: inline-block;
    background: rgba(63, 208, 200, 0.14);
    border: 1px solid rgba(63, 208, 200, 0.45);
    color: var(--teal);
    font-weight: 700;
    font-size: 0.9rem;
    border-radius: 999px;
    padding: 5px 14px;
    margin: 0 0 12px;
  }
  .hero-now {
    font-size: 1.05rem;
    color: #f3f4f6;
    margin: 0 0 16px;
    max-width: 720px;
  }
  .hero-cta {
    padding: 14px 26px;
    font-size: 1.06rem;
    border-radius: 10px;
  }
  .section-heading {
    margin: 28px 0 8px;
    font-size: 1.3rem;
  }
  .headline-sm {
    font-family: Georgia, "Times New Roman", serif;
    font-size: 1.15rem;
    font-weight: 700;
    line-height: 1.35;
    color: #f9fafb;
  }
  .services-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 14px;
    margin: 14px 0 22px;
  }
  .services-grid .card {
    margin: 0;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .recap-links {
    margin: 8px 0 12px;
    padding-left: 18px;
    font-size: 0.9rem;
  }
`;

export function renderHomeHtml({ editions = [] } = {}) {
  const morning = editions.find((e) => e.kind === 'morning') || null;
  const evening = editions.find((e) => e.kind === 'evening') || null;
  const recapList = latestRecapLinks(editions);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0e17">
<title>Cape May Dispatch — Home</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<style>
${DARK_BRAND_CSS}
${HOME_EXTRA_CSS}
</style>
</head>
<body>
  <div class="wrap">
    <header class="site">
      <a class="brand" href="/home">${lighthouseMarkSvg()} <span>Cape May Dispatch</span></a>
      <nav class="site-nav" aria-label="Site navigation"><a href="/">Live Map</a><a href="/dispatch">Daily Brief</a><a href="/property-report">Property Report</a><a href="/contractor-request">Contractors</a><a href="/property-management">Property Mgmt</a><a href="/emergency-preparedness">Preparedness</a><a id="nav-signin" href="/login">Sign in</a></nav>
    </header>
    <main>
      <section class="live-hero" aria-label="Live map overview">
        <div class="live-hero-top">
          ${lighthouseMarkSvg()}
          <div>
            <p class="eyebrow">Cape May County, New Jersey</p>
            <h1>Cape May County, live.</h1>
          </div>
        </div>
        <p id="hero-incident-count" class="hero-status-pill" hidden></p>
        <p id="hero-happening-now" class="hero-now">Live scanner calls, weather alerts, tides, aircraft, boats, and public property records — updated as it happens across Cape May County.</p>
        ${artworkSlot('home-hero', 'Live map hero panel artwork')}
        <div class="cta-row">
          <a class="btn hero-cta" href="/">Open the Live Map</a>
          <a class="btn is-quiet" href="/dispatch">Read The Daily Dispatch</a>
          <a class="btn is-quiet" href="/property">Look up a Property</a>
        </div>
      </section>

      <h2 class="section-heading">The Daily Dispatch — AM &amp; PM Editions</h2>
      <div class="grid">
        ${editionCard('morning', morning)}
        ${editionCard('evening', evening)}
      </div>
      <p style="text-align:center"><a href="/dispatch">All Daily Dispatch editions &rarr;</a></p>

      <h2 class="section-heading">Services for Cape May County</h2>
      <div class="services-grid">
        <section class="card">
          <div>
            <p class="eyebrow">Morning &amp; Evening</p>
            <h3>Daily Brief</h3>
            ${artworkSlot('service-daily-brief', 'Daily Brief card artwork')}
            <p>Twice-daily county recaps written after the 8 AM and 8 PM pattern evals — what happened overnight or today, and what to watch next.</p>
            ${recapList}
          </div>
          <p><a class="btn is-quiet" href="/dispatch">Read the Daily Brief</a></p>
        </section>

        <section class="card">
          <div>
            <p class="eyebrow">Public Records &amp; Risk</p>
            <h3>Home Property Report</h3>
            ${artworkSlot('service-property-report', 'Home Property Report card artwork')}
            <p>Parcel details, county assessment, sales history, FEMA flood zone, nearby incidents, and storm risk in one plain-English sheet. White-label versions available for realtors.</p>
          </div>
          <p><a class="btn is-quiet" href="/property-report">See what&rsquo;s in the report</a></p>
        </section>

        <section class="card">
          <div>
            <p class="eyebrow">Local Trades</p>
            <h3>Contractor Request</h3>
            ${artworkSlot('service-contractor-request', 'Contractor Request card artwork')}
            <p>Handyman repairs, storm board-up and cleanup, pre-listing punch lists, and drone roof inspections — performed by Essential Trade Contractors LLC with photography by Listing Pixl.</p>
          </div>
          <p><a class="btn is-quiet" href="/contractor-request">Request a contractor</a></p>
        </section>

        <section class="card">
          <div>
            <p class="eyebrow">For Managers &amp; Hosts</p>
            <h3>Property Management</h3>
            ${artworkSlot('service-property-management', 'Property Management card artwork')}
            <p>Portfolio alerts per property, turnover condition photos, seasonal open and close packages, storm documentation for insurance, and priority contractor requests.</p>
          </div>
          <p><a class="btn is-quiet" href="/property-management">Sign up your portfolio</a></p>
        </section>

        <section class="card">
          <div>
            <p class="eyebrow">Storm &amp; Flood Readiness</p>
            <h3>Emergency Preparedness</h3>
            ${artworkSlot('service-emergency-preparedness', 'Emergency Preparedness card artwork')}
            <p>Watchlist alerts for your street, your child&rsquo;s school, or your second home, plain-words storm checklists, and post-storm timestamped incident proof.</p>
          </div>
          <p><a class="btn is-quiet" href="/emergency-preparedness">Get prepared</a></p>
        </section>
      </div>

      <section class="card">
        <h2>Members</h2>
        <div id="signin-slot">
          <p>Sign in to keep watched places and get alerts when something happens near them. Accounts are free.</p>
          <p><a class="btn" href="/login">Sign in</a> <a class="btn is-quiet" href="/account">My account</a></p>
        </div>
      </section>

      <footer class="site-footer">
        <p>Cape May Dispatch is an independent situational-awareness service for Cape May County, New Jersey, built from public data sources. It is not a 9-1-1 service: in an emergency, call 9-1-1. The AM/PM reports are written from an AI pattern eval and are labelled as such on the Dispatch page — hypotheses with stated confidence, not official forecasts or guidance.</p>
        <div class="footer-links">
          <a href="/">Live Map</a>
          <a href="/dispatch">Daily Dispatch</a>
          <a href="/property">Property File</a>
          <a href="/news">News</a>
          <a href="/submit">Share Media</a>
          <a href="/feedback">Feedback</a>
          <a href="/support">Support</a>
          <a href="/privacy">Privacy</a>
          <a href="/terms">Terms</a>
        </div>
      </footer>
    </main>
  </div>
  <script src="/home/app.js" defer></script>
</body>
</html>`;
}

export function createHomePageHandler(deps = {}) {
  const store = deps.store || createBroadcastStore(broadcastStoreDir());
  return async function handleHomeRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== '/home' && pathname !== '/home/app.js') return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
      });
      res.end('Method Not Allowed');
      return true;
    }
    const isJs = pathname.endsWith('.js');
    res.writeHead(200, {
      ...BROWSER_HEADERS,
      'Content-Type': isJs
        ? 'text/javascript; charset=utf-8'
        : 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=120',
    });
    res.end(
      req.method === 'HEAD'
        ? undefined
        : isJs
          ? HOME_CLIENT_JS
          : renderHomeHtml({ editions: store.listEditions(60) }),
    );
    return true;
  };
}

export const handleHomeRequest = createHomePageHandler();

export function installHomeRoutes(server, deps = {}) {
  const handler = createHomePageHandler(deps);
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Home page failed.' }));
        }
      });
  });
}
