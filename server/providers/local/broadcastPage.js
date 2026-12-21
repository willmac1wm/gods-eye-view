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
import {
  artworkSlot,
  escapeHtml as esc,
  renderServicePageShell,
} from './servicePageShell.js';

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
    ? `<section class="card dispatch-section dispatch-section--ahead"><h2>The days ahead — what to watch</h2>` +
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
    `<section class="card dispatch-lead">` +
    `<p class="dateline">Cape May County, N.J. — ${esc(dateLine(e.passAt))} · ` +
    `<span class="edition-kind edition-kind--${esc(e.kind)}">${e.kind === 'morning' ? 'Morning' : 'Evening'} Edition</span> · from the ${esc(timeLine(e.passAt))} pattern eval</p>` +
    `<h1 class="headline">${esc(e.headline)}</h1>` +
    `<p class="deck">${esc(e.deck)}</p>` +
    `<p class="ailabel">${esc(e.label)}</p>` +
    `</section>` +
    `<section class="card dispatch-section dispatch-section--recap"><h2>${e.kind === 'morning' ? 'The night just passed' : 'The day just passed'}</h2>${recap}</section>` +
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
        ? `<li class="archive-current"><strong>${esc(dateLine(e.passAt))} — ${e.kind === 'morning' ? 'Morning' : 'Evening'}</strong> (this edition)</li>`
        : `<li><a href="/dispatch?edition=${encodeURIComponent(e.id)}">${esc(dateLine(e.passAt))} — ${e.kind === 'morning' ? 'Morning' : 'Evening'}</a>: ${esc(e.headline)}</li>`,
    )
    .join('');
  return `<section class="card dispatch-archive"><h2>Earlier editions</h2><ul class="archive">${items}</ul></section>`;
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
    `<section class="card dispatch-empty"><h1 class="headline">No edition yet</h1>` +
    `<p>${why}</p>` +
    `<p>Meanwhile the <a href="/">live map</a> and the <a href="/news">news page</a> carry the current picture as it happens.</p></section>`
  );
}

const DISPATCH_EXTRA_CSS = `
  :root {
    --pink: #ff4fa3;
  }
  .dispatch-masthead {
    position: relative;
    overflow: hidden;
    background:
      radial-gradient(circle at top right, rgba(255, 79, 163, 0.14), transparent 52%),
      radial-gradient(circle at bottom left, rgba(63, 208, 200, 0.12), transparent 54%),
      linear-gradient(180deg, var(--bg-deep), var(--panel));
    border-color: rgba(56, 189, 248, 0.3);
  }
  .dispatch-masthead::before {
    content: "";
    position: absolute;
    inset: 0 0 auto 0;
    height: 3px;
    background: linear-gradient(90deg, var(--teal), var(--pink), var(--accent));
  }
  .masthead {
    text-align: center;
    border-bottom: 3px double rgba(63, 208, 200, 0.45);
    padding-bottom: 14px;
    margin-bottom: 18px;
  }
  .masthead .paper {
    font-family: Georgia, "Times New Roman", serif;
    font-size: clamp(1.7rem, 5vw, 2.35rem);
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 1.15;
    color: #f9fafb;
    margin: 0;
  }
  .masthead .tag {
    color: var(--teal);
    font-size: 0.78rem;
    font-weight: 700;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    margin: 6px 0 0;
  }
  .dispatch-masthead .artwork-frame--hero {
    margin: 16px 0 0;
    border-color: rgba(56, 189, 248, 0.28);
  }
  .dispatch-masthead .artwork-frame--hero img {
    aspect-ratio: 16 / 7;
    max-height: 290px;
    object-position: center 58%;
  }
  .dispatch-lead {
    background: linear-gradient(180deg, rgba(15, 23, 42, 0.92), var(--panel));
    border-color: rgba(56, 189, 248, 0.28);
  }
  .dateline {
    color: var(--muted);
    font-size: 0.88rem;
    margin: 0 0 10px;
    letter-spacing: 0.01em;
  }
  .edition-kind {
    font-weight: 700;
  }
  .edition-kind--morning {
    color: var(--teal);
  }
  .edition-kind--evening {
    color: var(--pink);
  }
  h1.headline {
    font-family: Georgia, "Times New Roman", serif;
    font-size: clamp(1.48rem, 4.2vw, 2rem);
    line-height: 1.22;
    margin: 0 0 12px;
    color: #f9fafb;
    overflow-wrap: break-word;
  }
  .deck {
    font-size: 1.08rem;
    line-height: 1.6;
    color: #e5e7eb;
    margin: 0 0 16px;
    max-width: 72ch;
  }
  .ailabel {
    background: rgba(56, 189, 248, 0.08);
    border: 1px solid rgba(56, 189, 248, 0.24);
    border-left: 3px solid var(--accent);
    border-radius: 10px;
    padding: 12px 14px;
    font-size: 0.87rem;
    line-height: 1.55;
    color: #cbd5e1;
    margin: 0;
  }
  .card.notice {
    border-color: rgba(251, 191, 36, 0.35);
    border-left: 4px solid var(--warn);
    background: rgba(251, 191, 36, 0.1);
  }
  .card.notice h2 {
    color: #fde68a;
  }
  .card.notice p {
    color: #f3f4f6;
    overflow-wrap: break-word;
  }
  .dispatch-section h2,
  .dispatch-archive h2 {
    font-size: 1.18rem;
    margin: 0 0 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
    color: #f9fafb;
  }
  .dispatch-section--recap {
    border-top: 2px solid rgba(63, 208, 200, 0.45);
  }
  .dispatch-section--ahead {
    border-top: 2px solid rgba(255, 79, 163, 0.45);
  }
  .dispatch-archive {
    border-top: 2px solid rgba(56, 189, 248, 0.45);
  }
  .story {
    padding: 14px 0;
    border-top: 1px solid var(--border);
  }
  .story:first-of-type {
    border-top: 0;
    padding-top: 4px;
  }
  .story:last-of-type {
    padding-bottom: 2px;
  }
  .story h3 {
    margin: 0 0 6px;
    font-size: 1.04rem;
    line-height: 1.4;
    color: #f9fafb;
    overflow-wrap: break-word;
  }
  .story p {
    margin: 0;
    color: #d1d5db;
  }
  .story p strong {
    color: var(--teal);
  }
  .conf {
    display: inline-block;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    border-radius: 999px;
    padding: 2px 9px;
    vertical-align: middle;
    margin-left: 6px;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .conf-high {
    background: rgba(63, 208, 200, 0.14);
    border-color: rgba(63, 208, 200, 0.42);
    color: var(--teal);
  }
  .conf-moderate {
    background: rgba(56, 189, 248, 0.14);
    border-color: rgba(56, 189, 248, 0.42);
    color: var(--accent);
  }
  .conf-low {
    background: rgba(255, 79, 163, 0.15);
    border-color: rgba(255, 79, 163, 0.42);
    color: #ff85c0;
  }
  ul.archive {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  ul.archive li {
    margin: 0;
    padding: 10px 4px;
    border-top: 1px solid var(--border);
    line-height: 1.5;
    overflow-wrap: break-word;
  }
  ul.archive li:first-child {
    border-top: 0;
    padding-top: 4px;
  }
  ul.archive li.archive-current {
    background: rgba(63, 208, 200, 0.08);
    border: 1px solid rgba(63, 208, 200, 0.28);
    border-left: 3px solid var(--teal);
    border-radius: 8px;
    padding: 10px 12px;
    margin: 6px 0;
  }
  ul.archive li.archive-current + li {
    border-top: 0;
  }
  ul.archive li.archive-current strong {
    color: #f9fafb;
  }
  ul.archive a {
    font-weight: 600;
    text-decoration: none;
  }
  ul.archive a:hover {
    text-decoration: underline;
  }
  .sources {
    background: var(--panel-alt);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 18px;
    margin: 16px 0;
    color: var(--muted);
    font-size: 0.84rem;
  }
  .sources p {
    margin: 0;
    color: var(--muted);
    font-size: 0.84rem;
  }
  @media (max-width: 600px) {
    .wrap {
      padding-left: 14px;
      padding-right: 14px;
    }
    .page-hero,
    .card {
      padding: 16px;
    }
    .masthead .tag {
      letter-spacing: 0.14em;
    }
    .dispatch-masthead .artwork-frame--hero img {
      aspect-ratio: 16 / 9;
      max-height: 220px;
    }
    .conf {
      margin-left: 0;
      margin-top: 4px;
    }
  }
  @media print {
    .dispatch-masthead,
    .dispatch-lead,
    .sources {
      background: #fff;
      color: #111;
      border-color: #999;
    }
    .dispatch-masthead::before {
      display: none;
    }
    .masthead {
      border-bottom-color: #111;
    }
    .masthead .paper,
    .headline,
    .card h2,
    .story h3,
    .deck,
    .story p,
    .card.notice h2,
    .card.notice p {
      color: #111;
    }
    .masthead .tag,
    .dateline,
    .ailabel,
    .sources,
    .sources p {
      color: #444;
    }
    .ailabel,
    .conf,
    .card.notice,
    ul.archive li.archive-current {
      background: #fff;
      border-color: #999;
      color: #111;
    }
  }
`;

export function renderBroadcastHtml({ status, edition }) {
  const editions = status.editions || [];
  const notice = status.failure
    ? failureHtml(status.failure, Boolean(edition))
    : '';
  const bodyHtml =
    `<section class="page-hero dispatch-masthead" aria-label="The Daily Dispatch masthead">` +
    `<div class="masthead">` +
    `<p class="paper">The Daily Dispatch</p>` +
    `<p class="tag">Cape May County · Morning &amp; Evening Editions</p>` +
    `</div>` +
    `${artworkSlot('daily-brief-hero')}` +
    `</section>` +
    notice +
    (edition
      ? editionHtml(edition) + archiveHtml(editions, edition.id)
      : emptyHtml(status.state));
  return renderServicePageShell({
    title: 'The Daily Dispatch',
    activeSlug: 'dispatch',
    bodyHtml,
    extraCss: DISPATCH_EXTRA_CSS,
  });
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
