/**
 * The Daily Dispatch page:
 *   GET / HEAD  /broadcast            the front page (latest edition)
 *   GET / HEAD  /dispatch             the same front page (alias)
 *   GET         /broadcast?edition=…  one earlier edition
 *
 * A light, server-rendered newspaper front page — no globe, no client
 * JS. The latest edition composed from the twice-daily AI pattern pass
 * (see dailyBroadcast.js) is the front page; earlier editions stay
 * reachable from the archive list. When no edition exists the page
 * says exactly why (the eval is off, or no pass has completed yet) —
 * it never fills the space with invented copy.
 */
import { BROWSER_HEADERS } from '../../../build/vite.js';
import {
  broadcastEnabled,
  broadcastStatus,
  broadcastStoreDir,
  broadcastTickMs,
  composeIfNewPass,
  createBroadcastStore,
  patternStoreDir,
  recordAttemptIfNew,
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
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date(iso));

const timeLine = (iso) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));

function confidenceChip(label) {
  return label
    ? ` <span class="conf conf-${esc(label)}">${esc(label)} confidence</span>`
    : '';
}

function editionHtml(e) {
  const recap = e.recap
    .map(
      (n) =>
        `<article class="story"><h3>${esc(n.title)}${confidenceChip(n.confidenceLabel)}</h3>` +
        `<p>${esc(n.description)}</p></article>`,
    )
    .join('');
  const ahead = e.ahead.length
    ? `<section class="card"><h2>The days ahead — what to watch</h2>` +
      e.ahead
        .map(
          (n) =>
            `<article class="story"><h3>${esc(n.title)}${confidenceChip(n.confidenceLabel)}</h3>` +
            `<p><strong>Watch:</strong> ${esc(n.watch)}</p></article>`,
        )
        .join('') +
      `</section>`
    : '';
  const prov = e.provenance || {};
  return (
    `<p class="dateline">Cape May County, N.J. — ${esc(dateLine(e.passAt))} · ` +
    `${e.kind === 'morning' ? 'Morning' : 'Evening'} Edition · from the ${esc(timeLine(e.passAt))} pattern eval</p>` +
    `<h1 class="headline">${esc(e.headline)}</h1>` +
    `<p class="deck">${esc(e.deck)}</p>` +
    `<p class="ailabel">${esc(e.label)}</p>` +
    `<section class="card"><h2>${e.kind === 'morning' ? 'The night just passed' : 'The day just passed'}</h2>${recap}</section>` +
    ahead +
    `<footer class="sources"><p>Composed automatically from the pattern eval's stored notes — ` +
    `${esc(prov.notes ?? '—')} pattern note${prov.notes === 1 ? '' : 's'}${prov.model ? ` · model ${esc(prov.model)}` : ''}` +
    `${typeof prov.costUsd === 'number' ? ` · eval cost $${prov.costUsd.toFixed(4)}` : ''}. ` +
    `The eval's evidence and reasoning stay in the pattern notes; this page adds no facts of its own.</p></footer>`
  );
}

function archiveHtml(editions, currentId) {
  if (editions.length < 2) return '';
  const items = editions
    .map((e) =>
      e.id === currentId
        ? `<li><strong>${esc(dateLine(e.passAt))} — ${e.kind === 'morning' ? 'Morning' : 'Evening'}</strong> (this edition)</li>`
        : `<li><a href="/dispatch?edition=${encodeURIComponent(e.id)}">${esc(dateLine(e.passAt))} — ${e.kind === 'morning' ? 'Morning' : 'Evening'}</a>: ${esc(e.headline)}</li>`,
    )
    .join('');
  return `<section class="card"><h2>Earlier editions</h2><ul class="archive">${items}</ul></section>`;
}

/**
 * The notice shown when the most recent pass produced no edition:
 * the expected edition did not publish, with the recorded reason —
 * never silence dressed up as the previous edition being current.
 */
function failureHtml(failure, hasEditionBelow) {
  const kindLabel = failure.kind === 'morning' ? 'Morning' : 'Evening';
  const when = timeLine(new Date(failure.passAt).toISOString());
  // Two honest shapes: the eval ran and produced nothing usable
  // (a noteless pass), or the eval never ran at all (refused, timed
  // out, or missed while the server was down) — the recorded reason
  // says which, and the sentence must not claim a run that did not
  // happen.
  const lead =
    failure.ran === false
      ? `The ${esc(when)} pattern eval produced no edition — ${esc(failure.reason)}.`
      : `The ${esc(when)} pattern eval ran, but ${esc(failure.reason)}.`;
  return (
    `<section class="card notice" role="status"><h2>${kindLabel} edition did not publish</h2>` +
    `<p>${lead}</p>` +
    (hasEditionBelow
      ? `<p>The edition below is the most recent one that did publish.</p></section>`
      : `<p>No edition has published yet.</p></section>`)
  );
}

function emptyHtml(state) {
  const why =
    state === 'waiting'
      ? 'The AI pattern eval is installed but no pass has completed yet. Editions are written right after the 8:00 AM and 8:00 PM evals — the first front page appears after the next one.'
      : 'The AI pattern eval is not running on this server yet, so there is no edition to print. When it is enabled, a new edition is written right after each 8:00 AM and 8:00 PM eval — the previous night or day, and what to watch in the days ahead.';
  return (
    `<h1 class="headline">No edition yet</h1>` +
    `<section class="card"><p>${why}</p>` +
    `<p>Meanwhile the <a href="/">live map</a> and the <a href="/news">news page</a> carry the current picture as it happens.</p></section>`
  );
}

export function renderBroadcastHtml({ status, edition }) {
  const editions = status.editions || [];
  const notice = status.failure
    ? failureHtml(status.failure, Boolean(edition))
    : '';
  const body =
    notice +
    (edition
      ? editionHtml(edition) + archiveHtml(editions, edition.id)
      : emptyHtml(status.state));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0e17">
<title>The Daily Dispatch — Cape May Dispatch</title>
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
  .masthead { text-align:center; border-bottom:3px double var(--text); padding-bottom:14px; margin-bottom:18px; }
  .masthead .paper { font-family:Georgia, "Times New Roman", serif; font-size:2rem; font-weight:700; letter-spacing:0.02em; margin:0; }
  .masthead .tag { color:var(--muted); font-size:0.8rem; letter-spacing:0.24em; text-transform:uppercase; margin:4px 0 0; }
  .dateline { color:var(--muted); font-size:0.9rem; margin:0 0 8px; }
  h1.headline { font-family:Georgia, "Times New Roman", serif; font-size:2rem; line-height:1.2; margin:0 0 10px; }
  .deck { font-size:1.12rem; line-height:1.55; margin:0 0 12px; }
  .ailabel { background:#eef4f6; border:1px solid var(--border); border-radius:8px; padding:10px 14px; font-size:0.88rem; color:var(--muted); }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin:16px 0; }
  .card.notice { background:#fdf3e7; border-color:#d9a05b; }
  .card h2 { margin:0 0 10px; font-size:1.15rem; }
  .story { padding:10px 0; border-top:1px solid var(--border); }
  .story:first-of-type { border-top:0; }
  .story h3 { margin:0 0 4px; font-size:1.02rem; }
  .story p { margin:0; }
  .conf { font-size:0.72rem; font-weight:700; letter-spacing:0.05em; text-transform:uppercase; border-radius:999px; padding:2px 8px; vertical-align:middle; }
  .conf-high { background:#dcfce7; color:#166534; }
  .conf-moderate { background:#fef3c7; color:#92400e; }
  .conf-low { background:#fee2e2; color:#991b1b; }
  ul.archive { margin:0; padding-left:18px; }
  .sources { color:var(--muted); font-size:0.78rem; margin-top:28px; border-top:1px solid var(--border); padding-top:12px; }
  ${LIGHTHOUSE_CSS}
  @media print { body { background:#fff; } header.site nav { display:none; } .card { break-inside:avoid; border-color:#999; } .wrap { max-width:none; padding:0; } }
</style>
</head>
<body>
  <div class="wrap">
    <header class="site">
      <a class="brand" href="/home">${lighthouseMarkSvg()} <span>Cape May Dispatch</span></a>
      <nav aria-label="Site navigation"><a href="/">Live Map</a><a href="/news">News</a><a href="/property">Property File</a><a href="/submit">Share media</a></nav>
    </header>
    <div class="masthead">
      <p class="paper">The Daily Dispatch</p>
      <p class="tag">Cape May County · Morning &amp; Evening Editions</p>
    </div>
    <main>
      ${body}
    </main>
  </div>
</body>
</html>`;
}

export function createBroadcastPageHandler(deps = {}) {
  const patternDir = deps.patternDir || patternStoreDir();
  const store = deps.store || createBroadcastStore(broadcastStoreDir());
  return async function handleBroadcastRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== '/broadcast' && pathname !== '/dispatch') return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        ...BROWSER_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
      });
      res.end('Method Not Allowed');
      return true;
    }
    const status = broadcastStatus({ patternDir, store });
    const wanted = url.searchParams.get('edition');
    const edition = wanted
      ? status.editions.find((e) => e.id === wanted) || null
      : status.editions[0] || null;
    res.writeHead(200, {
      ...BROWSER_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=120',
    });
    res.end(
      req.method === 'HEAD'
        ? undefined
        : renderBroadcastHtml({ status, edition }),
    );
    return true;
  };
}

export const handleBroadcastRequest = createBroadcastPageHandler();

/**
 * Serve /broadcast (and its /dispatch alias) and run the composer tick: every few minutes, check
 * whether a new pattern pass has landed and compose its edition. The
 * tick is the whole publishing pipeline — an edition exists only
 * because a real eval produced the notes behind it.
 */
export function installBroadcastRoutes(server, deps = {}) {
  const patternDir = deps.patternDir || patternStoreDir();
  const store = deps.store || createBroadcastStore(broadcastStoreDir());
  const handler = createBroadcastPageHandler({ patternDir, store });
  server.middlewares.use((req, res, next) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Dispatch page failed.' }));
        }
      });
  });
  if (broadcastEnabled() && !deps.noTick) {
    const tick = () => {
      try {
        composeIfNewPass({ patternDir, store });
      } catch {
        // A broken store read must never take the server down; the
        // page keeps serving the last good editions and says so.
      }
      try {
        recordAttemptIfNew({ patternDir, store });
      } catch {
        // Same rule for the attempt record.
      }
    };
    tick();
    const timer = setInterval(tick, broadcastTickMs());
    timer.unref?.();
  }
}
