/**
 * Home page:
 *   GET / HEAD  /home            the front door (explainer + sign-in)
 *   GET         /home/app.js     its client script (CSP: script-src 'self')
 *
 * William's Dec 16, 2026 direction: a home screen like an explainer
 * with a sign-in screen; the lighthouse in the top left with "Cape
 * May Dispatch" takes you back here; on it are the AM and PM reports
 * and the link onward to the live map page.
 *
 * Server-rendered like the other light pages. The AM/PM cards read
 * the Daily Broadcast editions store (dailyBroadcast.js) — the
 * latest morning edition and the latest evening edition. A kind that
 * has not been written yet says when it lands; nothing is invented
 * to fill the card. Sign-in itself is the existing /login page
 * (auth.js); the small client script only personalizes the slot when
 * /api/auth/me says a member is already signed in.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import {
  broadcastStoreDir,
  createBroadcastStore,
} from './dailyBroadcast.js';
import { LIGHTHOUSE_CSS, lighthouseMarkSvg } from './lighthouseMark.js';

const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );

const dateLine = (iso) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(new Date(iso));

const CLIENT_JS = `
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
`;

function editionCard(kind, edition) {
  const label = kind === 'morning' ? 'AM Report' : 'PM Report';
  const when =
    kind === 'morning'
      ? 'Written after the 8:00 AM eval, from the night just passed.'
      : 'Written after the 8:00 PM eval, from the day just passed.';
  if (!edition) {
    return (
      `<section class="card report"><h2>${label}</h2><p>${when}</p>` +
      `<p class="muted">No ${kind} edition yet — the first one lands right after the next ${kind === 'morning' ? '8:00 AM' : '8:00 PM'} eval.</p></section>`
    );
  }
  return (
    `<section class="card report"><h2>${label} — ${esc(dateLine(edition.passAt))}</h2>` +
    `<p class="headline-sm">${esc(edition.headline)}</p>` +
    `<p>${esc(edition.deck)}</p>` +
    `<p><a class="btn is-quiet" href="/broadcast?edition=${encodeURIComponent(edition.id)}">Read this edition</a></p></section>`
  );
}

export function renderHomeHtml({ editions = [] } = {}) {
  const morning = editions.find((e) => e.kind === 'morning') || null;
  const evening = editions.find((e) => e.kind === 'evening') || null;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0e17">
<title>Cape May Dispatch — Home</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<style>
  :root { --bg:#f7f5f0; --panel:#ffffff; --border:#d8d2c4; --text:#1c2330; --muted:#5b6472; --accent:#0e7490; }
  * { box-sizing: border-box; }
  html, body { margin:0; padding:0; background:var(--bg); color:var(--text); font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height:1.6; }
  .wrap { max-width:860px; margin:0 auto; padding:24px 18px 56px; }
  header.site { display:flex; justify-content:space-between; gap:12px; padding-bottom:16px; margin-bottom:20px; border-bottom:1px solid var(--border); }
  .brand { font-weight:700; color:var(--text); text-decoration:none; display:flex; align-items:center; gap:10px; }
  .brand .lh-mark { width:38px; height:38px; }
  nav a { color:var(--muted); text-decoration:none; margin-left:14px; font-size:0.9rem; }
  .hero { text-align:center; padding:18px 0 6px; }
  .hero .lh-mark { width:104px; height:104px; margin:0 auto; }
  .hero h1 { font-family:Georgia, "Times New Roman", serif; font-size:2.3rem; line-height:1.15; margin:16px 0 10px; }
  .hero p { max-width:640px; margin:0 auto 12px; font-size:1.06rem; }
  .cta { display:inline-block; background:var(--accent); color:#fff; font-weight:700; border-radius:10px; padding:14px 26px; font-size:1.05rem; text-decoration:none; margin-top:8px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(250px, 1fr)); gap:14px; margin:18px 0; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin:16px 0; }
  .grid .card { margin:0; }
  .card h2 { margin:0 0 8px; font-size:1.12rem; }
  .card p { margin:0 0 8px; }
  .headline-sm { font-family:Georgia, "Times New Roman", serif; font-size:1.2rem; font-weight:700; line-height:1.3; }
  .muted { color:var(--muted); }
  .btn { display:inline-block; background:var(--accent); color:#fff; font-weight:700; border-radius:8px; padding:10px 16px; text-decoration:none; }
  .btn.is-quiet { background:transparent; color:var(--accent); border:1px solid var(--accent); }
  .sources { color:var(--muted); font-size:0.78rem; margin-top:28px; border-top:1px solid var(--border); padding-top:12px; }
  ${LIGHTHOUSE_CSS}
  @media print { body { background:#fff; } header.site nav { display:none; } .card { break-inside:avoid; border-color:#999; } .wrap { max-width:none; padding:0; } }
</style>
</head>
<body>
  <div class="wrap">
    <header class="site">
      <a class="brand" href="/home">${lighthouseMarkSvg()} <span>Cape May Dispatch</span></a>
      <nav aria-label="Site navigation"><a href="/">Live Map</a><a href="/broadcast">Broadcast</a><a href="/news">News</a><a href="/property">Property File</a><a id="nav-signin" href="/login">Sign in</a></nav>
    </header>
    <main>
      <section class="hero">
        ${lighthouseMarkSvg()}
        <h1>Cape May County, live.</h1>
        <p>Cape May Dispatch is one screen for everything moving in Cape May County — weather and tides, aircraft and vessels, scanner incidents, road and power status, and public property records — fused from public sources and updated as it happens.</p>
        <p>Twice a day, at 8 AM and 8 PM, an AI pattern eval reads the period just passed and writes the Daily Broadcast: what happened, and what to watch in the days ahead.</p>
        <a class="cta" href="/">Open the Live Map</a>
      </section>
      <div class="grid">
        ${editionCard('morning', morning)}
        ${editionCard('evening', evening)}
      </div>
      <p style="text-align:center"><a href="/broadcast">All broadcast editions →</a></p>
      <div class="grid">
        <section class="card"><h2>The Live Map</h2><p>The globe over Cape May County: flights, boats, weather radar, tides, cameras and incidents, all on one map.</p><p><a class="btn is-quiet" href="/">Open the map</a></p></section>
        <section class="card"><h2>Property File</h2><p>One address in, one report out — flood zone, assessment, sales and land character from public records.</p><p><a class="btn is-quiet" href="/property">Look up a property</a></p></section>
        <section class="card"><h2>News</h2><p>The county news wire, gathered from local sources through the day.</p><p><a class="btn is-quiet" href="/news">Read the news</a></p></section>
        <section class="card"><h2>Share media</h2><p>See something happening? Send a photo or video — submissions are reviewed before anything is published.</p><p><a class="btn is-quiet" href="/submit">Share media</a></p></section>
      </div>
      <section class="card">
        <h2>Members</h2>
        <div id="signin-slot">
          <p>Sign in to keep watched places and get alerts when something happens near them. Accounts are free.</p>
          <p><a class="btn" href="/login">Sign in</a> <a class="btn is-quiet" href="/account">My account</a></p>
        </div>
      </section>
      <footer class="sources"><p>Cape May Dispatch is an independent, free situational-awareness service for Cape May County, New Jersey, built from public data sources. It is not a 9-1-1 service: in an emergency, call 9-1-1. The AM/PM reports are written from an AI pattern eval and are labelled as such on the Broadcast page — hypotheses with stated confidence, not official forecasts or guidance.</p></footer>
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
          ? CLIENT_JS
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
